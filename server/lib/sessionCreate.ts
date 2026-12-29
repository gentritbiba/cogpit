import { finishSessionStartup } from "../agents/runtimeTypes"
import { editionModule } from "../edition"
import type { StartupAuthorizationContext } from "../../shared/contracts/sessionStartup"
import { worktreeStartups } from "../sessionStartup/readiness"
import { nativeBinding } from "../agents/nativeBindings"
import { isAbsolute } from "node:path"
import {
  agentKindForDirName,
  descriptorForDirName,
  projectDirNameFor,
  type AgentKind,
} from "../../shared/session/agent-descriptors"
import { runtimeFor } from "../agents/runtimes"
import type { AgentRuntime, StartSessionRequest, StartedSession } from "../agents/runtimes"
import { getDataRoot } from "../config"
import { dirs, isWithinDir, join, realpath } from "../helpers"
import { sessionFolderProblem } from "./folders"
import { resolveProjectCwd } from "./projectCwd"
import { ErrorCodes, RouteError } from "./routeError"
import { SessionCreationRequests } from "./sessionCreationRequests"
import { recordSessionOrigin } from "./sessionOrigins"
import { storeStartedSettings } from "./sessionSettings"
import { splitInstanceDirName, instanceDirName } from "../../shared/session/instances"
import { orchestrationStore } from "../orchestration/storage"
import { logAgentFailure } from "../agents/failureLog"

/**
 * Starting a session, for the create-and-send route and the session CLI alike.
 *
 * All the per-agent work — which transport creates the session, how its
 * transcript is named and found, how a failed create is rolled back — lives
 * behind `AgentRuntime.start`. What is left here is deciding the project and
 * working directory, and making retries of one request start one session.
 */

const creationRequests = new SessionCreationRequests(() => join(getDataRoot(), "session-creation-requests"), orchestrationStore)

function isUsablePath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && isAbsolute(value)
}

/**
 * The absolute directory a new session runs in.
 *
 * Two shapes of dirName meet here. Most agents encode the project path itself,
 * so decoding is exact and the only question is whether the result is usable.
 * Claude's encoding is lossy, so the path is either read back out of a
 * transcript already in the directory or supplied by the caller — and a
 * caller-supplied one is only trusted when it re-encodes to the same dirName,
 * which is what stops one project's request from writing into another's.
 */
async function resolveSpawnCwd(
  dirName: string,
  requestedCwd: string | undefined,
): Promise<string | RouteError> {
  const descriptor = descriptorForDirName(dirName)
  if (!descriptor.dirName.lossy) {
    const cwd = descriptor.dirName.decode(dirName)
    return isUsablePath(cwd)
      ? cwd
      : new RouteError(
          400,
          ErrorCodes.INVALID_REQUEST,
          `Invalid ${descriptor.displayName} project`,
        )
  }

  const projectDir = join(dirs.PROJECTS_DIR, dirName)
  if (!isWithinDir(dirs.PROJECTS_DIR, projectDir)) {
    return new RouteError(403, ErrorCodes.FORBIDDEN, "Access denied")
  }
  if (splitInstanceDirName(dirName).instanceId !== "default" && requestedCwd === undefined) return new RouteError(400, ErrorCodes.INVALID_REQUEST, "cwd is required for an isolated instance")
  if (requestedCwd === undefined) return await resolveProjectCwd(projectDir, dirName) ?? projectDir
  if (!isUsablePath(requestedCwd)) {
    return new RouteError(
      400,
      ErrorCodes.INVALID_REQUEST,
      "cwd must be a non-NUL absolute path",
    )
  }
  if (descriptor.dirName.encode(requestedCwd) !== dirName) {
    return new RouteError(400, ErrorCodes.INVALID_REQUEST, "cwd does not match dirName")
  }
  return requestedCwd
}

/**
 * The folder as the agent will record it. A POSIX process's cwd is always the
 * physical path, so an agent started through a symlink files its transcript
 * under the resolved folder; Windows keeps the path it was given.
 */
async function canonicalCwd(cwd: string): Promise<string> {
  if (process.platform === "win32") return cwd
  return await realpath(cwd).catch(() => cwd)
}

export interface CreateSessionInput extends Omit<StartSessionRequest, "dirName" | "cwd"> {
  /** The project to create the session under; derived from `cwd` when absent. */
  dirName?: string
  cwd?: string
  /** Which agent runs a session created from `cwd` alone. */
  instanceId?: string
  agent?: AgentKind
  /** The session that asked for this one, recorded so it can find its children. */
  parentSessionId?: string
  retry?: { requestId: string; scope: string }
  setupScope?: string
  authorizeStartup?: (context: StartupAuthorizationContext) => Promise<void>
  /** Runs in the initialized worktree before any installed setup step; only with `worktreeName`. */
  prepareWorktree?: (cwd: string, signal: AbortSignal) => Promise<void>
}

type StartFn = (runtime: AgentRuntime, request: StartSessionRequest) => Promise<StartedSession>

/**
 * Create a session for the HTTP route and the session CLI alike. Throws a
 * `RouteError` for a request that cannot name a usable project. `start` is how
 * the runtime is asked to start it; the route passes one that runs on its
 * caller's behalf.
 */
export async function createSession(
  input: CreateSessionInput,
  start: StartFn = (runtime, request) => runtime.start(request),
): Promise<StartedSession> {
  const { dirName: requestedDirName, cwd: requestedCwd, agent, instanceId, parentSessionId, retry, setupScope, authorizeStartup, prepareWorktree, ...request } = input
  if (!requestedDirName && !isUsablePath(requestedCwd)) {
    throw new RouteError(400, ErrorCodes.INVALID_REQUEST, "dirName or an absolute cwd is required")
  }
  const project = requestedDirName ?? projectDirNameFor(agent ?? agentKindForDirName(undefined), requestedCwd as string)
  const kind = agentKindForDirName(project)
  const scoped = splitInstanceDirName(project)
  const account = instanceId ?? (scoped.instanceId === "default" ? orchestrationStore().defaultAccount(kind) : scoped.instanceId)
  if (typeof account !== "string" || !/^[A-Za-z0-9-]+$/.test(account)) {
    throw new RouteError(400, ErrorCodes.INVALID_REQUEST, "Invalid account ID")
  }
  const dirName = instanceDirName(account, scoped.nativeDirName)
  const spawnCwd = await resolveSpawnCwd(requestedCwd === undefined && scoped.instanceId === "default" ? project : dirName, requestedCwd)
  if (spawnCwd instanceof RouteError) throw spawnCwd
  const missing = await sessionFolderProblem(spawnCwd)
  if (missing) throw new RouteError(400, ErrorCodes.INVALID_REQUEST, missing)
  const cwd = await canonicalCwd(spawnCwd)

  const runtime = runtimeFor(kind, account)
  const startRequest = {
    ...request,
    dirName: cwd === spawnCwd ? dirName : descriptorForDirName(dirName).dirName.encode(cwd),
    cwd,
  }
  const run = async () => {
    const launch = async (lifecycle: Pick<StartSessionRequest, "signal" | "beforeFirstTurn"> = {}) => {
      let sessionId: string | undefined
      const abort = () => { if (sessionId) void runtime.stop(sessionId).catch(() => {}) }
      lifecycle.signal?.addEventListener("abort", abort, { once: true })
      try {
        return await start(runtime, { ...startRequest, ...lifecycle, onSessionId: (id) => {
          sessionId = id
          request.onSessionId?.(id)
          if (lifecycle.signal?.aborted) abort()
        } })
      } catch (error) {
        logAgentFailure("start", { sessionId, kind, message: error instanceof Error ? error.message : String(error) })
        if (sessionId) await runtime.stop(sessionId).catch(() => {})
        throw error
      } finally { if (sessionId) finishSessionStartup(sessionId); lifecycle.signal?.removeEventListener("abort", abort) }
    }
    if (request.worktreeName) {
      if (editionModule().auth && !authorizeStartup) throw new RouteError(403, ErrorCodes.FORBIDDEN, "Worktree startup requires current execution authority")
      if (!runtime.descriptor.capabilities.worktrees) throw new RouteError(400, ErrorCodes.INVALID_REQUEST, "This provider does not support worktrees")
      return worktreeStartups.run({
        scope: setupScope ?? retry?.scope ?? "local",
        projectCwd: cwd,
        worktreeName: request.worktreeName,
        signal: request.signal,
        authorize: authorizeStartup,
        prepare: prepareWorktree,
        start: (lifecycle) => launch({ ...lifecycle, beforeFirstTurn: async (identity) => {
          await lifecycle.beforeFirstTurn(identity)
          await request.beforeFirstTurn?.(identity)
        } }),
      })
    }
    if (!authorizeStartup && !request.beforeFirstTurn && !request.signal) return launch()
    return launch({ signal: request.signal, beforeFirstTurn: async (identity) => {
      await authorizeStartup?.({ stage: "agent-start", projectCwd: cwd, ...identity })
      await request.beforeFirstTurn?.(identity)
    } })
  }
  const started = retry
    ? await creationRequests.run(retry.scope, retry.requestId, startRequest, run)
    : await run()
  orchestrationStore().ensureConversation(await nativeBinding(started.sessionId, kind, started.filePath, started.cwd ?? cwd))
  await storeStartedSettings(started.sessionId, { mode: started.permissionMode ?? request.permissions?.mode, effort: request.effort }).catch(() => {})
  if (parentSessionId) await recordSessionOrigin(started.sessionId, { parentSessionId, ...(request.name ? { name: request.name } : {}) })
  return started
}
