import { isSessionStarting } from "./runtimeTypes"
import { beforeFirstTurn } from "./startup"
import { descriptorFor } from "../../shared/session/agent-descriptors"
import {
  dirs,
  join,
  randomUUID,
  unlink,
} from "../helpers"
import { readInitialContent } from "./transcriptFile"
import { existsSync } from "node:fs"
import { fetchClaudeModels } from "./claudeModels"
import { claudeCliPath } from "./claudeExecutable"
import { agentNotInstalledError } from "./spawnError"
import { withControlQuery } from "./sdk"
import { activeProcesses, terminateTrackedSession } from "../processRegistry"
import {
  attachSubagentWatcher,
  cleanupAllSDKSessions,
  createSDKSession,
  describeErrorResult,
  getSDKPermissions,
  getSDKUserQuestions,
  interruptSDKTurn,
  isSDKQueryLive,
  listUserQuestionSessionIds,
  observeSDKResult,
  offersAlwaysAllow,
  resolveAllPermissions,
  resolvePermission,
  resolveUserQuestion,
  resumeSDKSession,
  sdkSessions,
  sendSDKMessage,
  stopSDKSession,
  type SDKSessionState,
} from "../sdk-session"
import { hasOutdatedConnections } from "./launchConnections"
import { findJsonlPath } from "../sessionPaths"
import { resolveSessionCwd } from "./sessionCwd"
import { withTimeout } from "./timeout"
import {
  AgentRuntimeError,
  reportSessionId,
  resolvedApproval,
  type AgentRuntime,
  type ApprovalDecision,
  type PendingApproval,
  type PendingQuestion,
  type SendOutcome,
  type SendRequest,
  type StartSessionRequest,
  type StartedSession,
  type TurnResult,
  type UserQuestionAnswers,
} from "./runtimeTypes"

/** Claude Code, driven through the Anthropic Agent SDK in `../sdk-session`. */

const descriptor = descriptorFor("claude")
const RUNTIME_CACHE_TTL_MS = 5 * 60 * 1000
const CONTROL_TIMEOUT_MS = 20_000

function transcriptPath(dirName: string, sessionId: string): {
  fileName: string
  filePath: string
} {
  const fileName = descriptor.sessionFile.name(sessionId)
  return { fileName, filePath: join(dirs.PROJECTS_DIR, dirName, fileName) }
}

/**
 * Turn an SDK `result` message into the normalised outcome.
 *
 * A failure has to carry the agent's own text: the HTTP response for a resume
 * stays open until this settles precisely so the user sees why the turn failed
 * rather than a generic 500.
 */
function turnResultFrom(result: Record<string, unknown>): TurnResult {
  if (!result.is_error) return { isError: false }
  return { isError: true, message: describeErrorResult(result) }
}

/** Bind the sub-agent watcher as soon as the transcript path is known. */
function watchSubagentsFor(state: SDKSessionState, filePath: string | null): void {
  if (filePath) {
    state.jsonlPath = filePath
    attachSubagentWatcher(state)
    return
  }
  void findJsonlPath(state.sessionId).then((found) => {
    if (!found) return
    state.jsonlPath = found
    attachSubagentWatcher(state)
  })
}

function sdkResumeOptions(req: SendRequest) {
  return {
    permissionMode: req.permissions?.mode,
    allowedTools: req.permissions?.allowedTools,
    disallowedTools: req.permissions?.disallowedTools,
    model: req.model,
    effort: req.effort,
    fastMode: req.fastMode,
    ultracode: req.ultracode,
    mcpConfig: req.mcpConfig,
  }
}

/** A process replaced between turns goes on with what it ran on, where the send names nothing else. */
function keepingSettings(state: SDKSessionState, named: ReturnType<typeof sdkResumeOptions>): ReturnType<typeof sdkResumeOptions> {
  return {
    permissionMode: named.permissionMode ?? state.permissionMode,
    allowedTools: named.allowedTools ?? state.allowedTools,
    disallowedTools: named.disallowedTools ?? state.disallowedTools,
    model: named.model || state.model,
    effort: named.effort || state.effort,
    fastMode: named.fastMode ?? state.fastMode,
    ultracode: named.ultracode ?? state.ultracode,
    mcpConfig: named.mcpConfig === undefined ? state.mcpConfig : named.mcpConfig,
  }
}

/** Open a long-lived SDK query and report when the CLI initializes it. */
function startInteractive(req: StartSessionRequest): Promise<StartedSession> {
  req.signal?.throwIfAborted()
  const sessionId = randomUUID()
  reportSessionId(req, sessionId)

  let readinessComplete = !req.beforeFirstTurn
  let initialized = false
  let succeeded: (() => void) | undefined
  let startupError: ((error: unknown) => void) | undefined
  const state = createSDKSession({
    sessionId,
    // An images-only send has no prompt; the SDK substitutes its own
    // "See the attached image(s)." for a falsy one either way.
    message: req.message ?? "",
    cwd: req.cwd,
    images: req.images,
    ...sdkResumeOptions(req),
    ultracode: !!req.ultracode,
    name: req.name,
    worktreeName: req.worktreeName,
    beforeFirstTurn: req.beforeFirstTurn ? async (identity) => {
      await beforeFirstTurn(req, { ...identity, nativeWorktree: !!req.worktreeName })
      readinessComplete = true
      if (initialized) succeeded?.()
    } : undefined,
    onStartupError: (error) => startupError?.(error),
  })

  return new Promise<StartedSession>((resolve, reject) => {
    let settled = false
    const succeed = async () => {
      if (settled || !readinessComplete) return
      settled = true
      req.signal?.removeEventListener("abort", abort)
      state.onInit = null
      state.onResult = null
      const dirName = descriptor.dirName.encode(state.cwd)
      const { fileName, filePath } = transcriptPath(dirName, sessionId)
      watchSubagentsFor(state, filePath)
      let initialContent: string | undefined
      try {
        initialContent = await readInitialContent(filePath)
      } catch {
        // The client polls for it; an unreadable file is not a failed spawn.
      }
      resolve({ sessionId, dirName, cwd: state.cwd, fileName, filePath, permissionMode: state.permissionMode, initialContent })
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      req.signal?.removeEventListener("abort", abort)
      state.onInit = null
      state.onResult = null
      stopSDKSession(sessionId)
      reject(new AgentRuntimeError(500, "SPAWN_FAILED", message))
    }

    const abort = () => {
      stopSDKSession(sessionId)
      startupError?.(req.signal?.reason ?? new Error("Session startup cancelled"))
    }
    startupError = (error) => {
      if (settled) return
      settled = true
      req.signal?.removeEventListener("abort", abort)
      state.onInit = null; state.onResult = null
      stopSDKSession(sessionId)
      reject(error)
    }
    succeeded = () => { void succeed() }
    state.onInit = () => { initialized = true; void succeed() }
    req.signal?.addEventListener("abort", abort, { once: true })
    if (req.signal?.aborted) abort()
    state.onResult = (result) => {
      state.onResult = null
      const outcome = turnResultFrom(result)
      if (outcome.isError) fail(outcome.message ?? "Claude returned an error")
      else if (!readinessComplete) fail("Claude ran its first prompt before session startup finished")
      else void succeed()
    }
  })
}

// ── Runtime snapshot ────────────────────────────────────────────────────────

interface ClaudeRuntimeSnapshot {
  available: true
  account: unknown
  usage: unknown
  models: unknown[]
  agents: unknown[]
  fetchedAt: number
}

let cachedSnapshot: ClaudeRuntimeSnapshot | null = null
let snapshotInFlight: Promise<ClaudeRuntimeSnapshot> | null = null

async function bestEffort<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise
  } catch {
    return null
  }
}

/**
 * Read account and plan usage through the SDK's authenticated control channel.
 *
 * There is no persistent connection to ask, so one is opened around the call:
 * a query whose prompt never yields, kept alive only long enough to issue
 * control requests. This avoids reading OAuth secrets out of the Keychain and
 * works on every platform the SDK supports.
 */
async function describeClaudeRuntime(force = false): Promise<ClaudeRuntimeSnapshot> {
  if (!force && cachedSnapshot && Date.now() - cachedSnapshot.fetchedAt < RUNTIME_CACHE_TTL_MS) {
    return cachedSnapshot
  }
  if (snapshotInFlight) return snapshotInFlight

  snapshotInFlight = withControlQuery({ maxTurns: 1 }, async (control) => {
    const [account, usage, models, agents] = await withTimeout(
      Promise.all([
        bestEffort(control.accountInfo()),
        bestEffort(control.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()),
        bestEffort(control.supportedModels()),
        bestEffort(control.supportedAgents()),
      ]),
      CONTROL_TIMEOUT_MS,
      "claude runtime",
    )
    cachedSnapshot = {
      available: true,
      account,
      usage,
      models: models ?? [],
      agents: agents ?? [],
      fetchedAt: Date.now(),
    }
    return cachedSnapshot
  })

  try {
    return await snapshotInFlight
  } finally {
    snapshotInFlight = null
  }
}

/**
 * Fail in plain words before spawning when there is no Claude Code to run.
 * Left to it, the SDK reports a missing binary with advice for developers.
 */
function requireInstalledCli(): void {
  const path = claudeCliPath()
  if (!path || !existsSync(path)) throw agentNotInstalledError("claude")
}

// ── The adapter ─────────────────────────────────────────────────────────────

export const claudeRuntime: AgentRuntime = {
  kind: "claude",
  descriptor,

  async start(req) {
    requireInstalledCli()
    return startInteractive(req)
  },

  async send(sessionId, req: SendRequest): Promise<SendOutcome> {
    if (isSessionStarting(sessionId)) return { delivery: "busy" }
    const live = sdkSessions.get(sessionId)
    if (live?.pluginSkillLoading) return { delivery: "busy" }
    if (req.onlyWhileRunning && (!isSDKQueryLive(live) || !live.running)) return { delivery: "busy" }
    const outdated = isSDKQueryLive(live) && hasOutdatedConnections(live) ? live : null
    if (isSDKQueryLive(live) && !outdated) {
      // The query is alive: put the message on its input stream and let the
      // frontend watch the transcript. It joins the turn in progress, or opens
      // the next one when the query sits idle between turns. A turn result can
      // arrive while background work is still running, so `running` is not a
      // liveness test.
      const joinsTurn = live.running
      if (joinsTurn && req.deliveryIntent === "queue") return { delivery: "busy" }
      const observed = req.commandId ? observeSDKResult(live) : null
      const state = sendSDKMessage(sessionId, req.message ?? "", req.images, {
        model: req.model,
        effort: req.effort,
        fastMode: req.fastMode,
        ultracode: req.ultracode,
        mcpConfig: req.mcpConfig,
      }, req.onlyWhileRunning ? { startsTurn: false } : undefined)
      if (!state) {
        observed?.cancel()
        throw new AgentRuntimeError(
          500,
          "INTERNAL_ERROR",
          "Failed to send message to running session",
        )
      }
      return { delivery: joinsTurn ? "enqueued" : "started", ...(observed ? { completion: observed.completion.then(turnResultFrom) } : {}) }
    }

    requireInstalledCli()
    const cwd = await resolveSessionCwd(req.cwd ?? outdated?.cwd, req.filePath)
    const current = sdkSessions.get(sessionId)
    // Stopped meanwhile: a message that was to replace its process does not bring it back.
    if (outdated && !current) throw new AgentRuntimeError(409, "CONFLICT", "The session was stopped before the message reached it")
    // Another send may have opened a process meanwhile, or the one to replace gone to work: look again.
    if (current !== live || (outdated && !hasOutdatedConnections(outdated))) return claudeRuntime.send(sessionId, req)
    const state = resumeSDKSession({
      sessionId,
      cwd,
      message: req.message ?? "",
      images: req.images,
      ...(outdated ? keepingSettings(outdated, sdkResumeOptions(req)) : sdkResumeOptions(req)),
    })
    watchSubagentsFor(state, req.filePath ?? null)

    // A queued message's request is answered already, so the chat hears of a
    // failure while its sender follows the turn.
    if (req.commandId) return { delivery: "started", completion: observeSDKResult(state, 1).completion.then(turnResultFrom) }

    // Any other resume reports its outcome on this request and nowhere else, so
    // the caller holds the HTTP response open until the turn finishes.
    const completion = new Promise<TurnResult>((resolve) => {
      state.onResult = (result) => {
        state.onResult = null
        resolve(turnResultFrom(result))
      }
    })
    return { delivery: "started", completion }
  },

  interrupt(sessionId) {
    return interruptSDKTurn(sessionId)
  },

  async stop(sessionId) {
    const stoppedQuery = stopSDKSession(sessionId)
    const stoppedProcess = terminateTrackedSession(sessionId)
    return stoppedQuery || stoppedProcess
  },

  async stopAll() {
    return { stopped: cleanupAllSDKSessions(), failed: 0 }
  },

  async deleteSession(sessionId, filePath) {
    terminateTrackedSession(sessionId)
    await unlink(filePath)
  },

  activity(sessionId) {
    const state = sdkSessions.get(sessionId)
    const live = isSDKQueryLive(state)
    return {
      live,
      running: state?.running === true || activeProcesses.has(sessionId),
      agentsRunning: live && state.backgroundAgents.size > 0,
    }
  },

  hasSession(sessionId) {
    return sdkSessions.has(sessionId)
  },

  listActive() {
    const active: Array<{ sessionId: string }> = []
    for (const [sessionId, state] of sdkSessions) {
      if (isSDKQueryLive(state)) active.push({ sessionId })
    }
    return active
  },

  listPendingApprovals(sessionId): PendingApproval[] {
    const ids = sessionId === undefined ? [...sdkSessions.keys()] : [sessionId]
    return ids.flatMap((id) => getSDKPermissions(id).map((request) => ({
      ...request,
      sessionId: id,
      availableDecisions: (offersAlwaysAllow(request)
        ? ["allow", "allow_always", "deny"]
        : ["allow", "deny"]) as ApprovalDecision[],
    })))
  },

  async respondToApproval(sessionId, requestId, decision) {
    return resolvePermission(sessionId, requestId, decision).found
  },

  async respondToAllApprovals(sessionId, decision) {
    // Every pending callback resolves in one pass: they are all parked in the
    // same map, so there is no window for a new one to arrive mid-batch.
    return resolveAllPermissions(sessionId, decision).map(resolvedApproval)
  },

  listPendingQuestions(sessionId): PendingQuestion[] {
    const ids = sessionId === undefined ? listUserQuestionSessionIds() : [sessionId]
    return ids.flatMap((id) => getSDKUserQuestions(id).map((question) => ({ ...question, skippable: descriptor.capabilities.skipQuestions })))
  },

  async answerQuestion(sessionId, questionId, answers: UserQuestionAnswers, unanswered) {
    return resolveUserQuestion(sessionId, questionId, answers, unanswered).found ? { message: null } : null
  },

  listModels: fetchClaudeModels,

  // Usage is written to the transcript as the turn runs, so an open session is
  // already fully on disk.
  async liveUsageRecords() {
    return []
  },

  async fork() {
    throw new AgentRuntimeError(400, "FORK_UNSUPPORTED", "Sessions branch by copying the transcript")
  },

  describeRuntime(force) {
    return describeClaudeRuntime(force)
  },

  async shutdown() {
    // The SDK owns no transport of its own: its children live in the shared
    // process registry, which the composition roots tear down separately.
  },
}
