import { isSessionStarting } from "./runtimeTypes"
import { beforeFirstTurn, isStartupFailure } from "./startup"
import { prepareManagedWorktree } from "./managedWorktree"
import { isValidContextWindowTokens } from "../../shared/session/contextWindowSettings"
import type { ChildProcess } from "node:child_process"
import { descriptorFor } from "../../shared/session/agent-descriptors"
import { asRecord } from "../../shared/objects"
import {
  CODEX_CLIENT_CAPABILITIES,
  codexAppServer,
  type InitializeResult,
  type JsonObject,
  type CodexThread,
  type McpToolCallRequest,
  type PendingApproval as CodexApproval,
} from "./codexAppServer"
import {
  createInterface,
  join,
  spawn,
  unlink,
} from "../helpers"
import { INITIAL_CONTENT_LIMIT, readInitialContent } from "./transcriptFile"
import { readTerminalInput } from "./codexApprovalCodec"
import { fetchCodexModels } from "./codexModels"
import { codexQuestions, type CodexAsyncQuestion } from "./codexQuestions"
import { friendlySpawnError } from "./spawnError"
import { cleanupTempFiles, writeTempImageFiles } from "./tempImages"
import { resolveAgentCommand } from "../lib/binaryResolver"
import { publishError } from "../lib/streamBus"
import { cogpitAgentEnv } from "../browser/agentEnv"
import { processConnections } from "./codexConnections"
import { configuredMcpServers } from "./codexSessionConfig"
import { NO_COGPIT_SESSION } from "../browser/paths"
import {
  getCodexThreadIdentity,
  isCodexAppServerUnavailable,
  continueCodexExecution,
  startCodexExecution,
  type CodexExecutionOptions,
  type CodexTurnModel,
} from "./codexExecution"
import {
  activeProcesses,
  persistentSessions,
  terminateTrackedSession,
  type PersistentSession,
} from "../processRegistry"
import { findNewestCodexSessionForCwd } from "../sessionPaths"
import { resolveSessionCwd } from "./sessionCwd"
import { storeFor } from "./index"
import {
  AgentRuntimeError,
  reportSessionId,
  resolvedApproval,
  selectAvailableDecision,
  type AgentRuntime,
  type ApprovalDecision,
  type PendingApproval,
  type SendOutcome,
  type SendRequest,
  type UserQuestionAnswers,
  type StartSessionRequest,
  type StartedSession,
  type TurnResult,
} from "./runtimeTypes"

/**
 * Codex, over the persistent `codex app-server --stdio` connection in
 * `./codexAppServer`, with the pre-app-server `codex exec` CLI as a fallback.
 *
 * The fallback is selected at runtime, not at build time: an installed CLI that
 * predates the app-server answers `initialize` with -32601 (or is missing
 * entirely), and `isCodexAppServerUnavailable` is what tells the two apart. The
 * three copies of that CLI path this module replaced had drifted — one handled
 * images, one capped stdout at half the lines, only one synthesised a result
 * from the exit code — so there is one of each here now.
 */

const descriptor = descriptorFor("codex")

/** Prompt substituted when a message carries only images. */
export const CODEX_IMAGE_ONLY_PROMPT = "Please use the attached image or images as context."

/** How long to wait for the CLI to write a rollout we can recognise as ours. */
const SESSION_DISCOVERY_TIMEOUT_MS = 60_000
const SESSION_DISCOVERY_INTERVAL_MS = 100
/**
 * How long a rollout recognised only by elimination waits for the CLI to
 * announce an id. The CLI writes its rollout a moment before printing the id,
 * and only an announced id can be reported as the caller's session.
 */
const ANNOUNCEMENT_GRACE_MS = 1_000
/** Enough of the CLI's stdout to seed the transcript view before it flushes. */
const MAX_INITIAL_STDOUT_LINES = 128

interface CodexIdentity {
  sessionId: string
  fileName: string
  filePath: string
}

function sessionsRoot(): string {
  return storeFor("codex").sessionsRoot() ?? ""
}

function validateContextWindow(value: unknown): void {
  if (!isValidContextWindowTokens(value)) {
    throw new AgentRuntimeError(400, "INVALID_REQUEST", "Context window must be a positive whole number of tokens or null")
  }
}

function executionOptions(
  req: StartSessionRequest | (SendRequest & { cwd: string }),
): CodexExecutionOptions {
  return {
    cwd: req.cwd,
    deliveryIntent: "deliveryIntent" in req ? req.deliveryIntent : undefined,
    onlyWhileRunning: "onlyWhileRunning" in req ? req.onlyWhileRunning : undefined,
    commandId: "commandId" in req ? req.commandId : undefined,
    message: req.message,
    images: req.images,
    permissions: req.permissions,
    model: req.model,
    effort: req.effort,
    contextWindowTokens: req.contextWindowTokens,
    fastMode: req.fastMode,
  }
}

type ThreadSettings = Omit<CodexExecutionOptions, "message" | "images" | "deliveryIntent" | "commandId" | "onlyWhileRunning">

// Question answers omit session settings. Preserve them so replies keep the
// thread's access mode, working directory, and model options.
const rememberedSettings = new Map<string, ThreadSettings>()

function rememberThreadSettings(sessionId: string, options: CodexExecutionOptions): void {
  const { message: _message, images: _images, reloadContextWindow: _reload, deliveryIntent: _intent, commandId: _command, onlyWhileRunning: _onlyWhileRunning, ...settings } = options
  rememberedSettings.set(sessionId, settings)
}

type ModelOptions = Pick<ThreadSettings, "model" | "effort" | "fastMode">

// A running turn keeps the model it started with and a steer carries input
// only, so what a steered send picks waits here for the thread's next turn.
const steeredModelOptions = new Map<string, ModelOptions>()

function namedModelOptions(options: CodexExecutionOptions): ModelOptions {
  return {
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
  }
}

// Codex accepts any model name, fails the turn when the provider will not serve
// it, and keeps that model for the thread's later turns. So each thread's last
// model Codex ran is kept here, to go back to once a turn's model is refused.
const acceptedModelOptions = new Map<string, CodexTurnModel>()
const refusedModelThreads = new Set<string>()

// Turns that started on a waiting model settle with the turn that answers in
// their place when Codex refuses it.
const fallbackCompletions = new Map<string, Promise<TurnResult>>()
const MAX_FALLBACK_COMPLETIONS = 64

function turnKey(sessionId: string, turnId: string): string {
  return JSON.stringify([sessionId, turnId])
}

function waitForTurn(sessionId: string, turnId: string): Promise<TurnResult> {
  return fallbackCompletions.get(turnKey(sessionId, turnId)) ?? codexAppServer.waitForCompletion(sessionId, turnId)
}

/** What a thread goes back to once its model was refused: the last one it ran, else Codex's recommended one. */
async function modelToRestore(sessionId: string): Promise<CodexTurnModel | undefined> {
  const accepted = acceptedModelOptions.get(sessionId)
  if (accepted?.model) return accepted
  const recommended = (await fetchCodexModels())?.find((option) => option.value === "")?.resolvedModel
  return recommended ? { model: recommended } : undefined
}

/** The send's own settings, without the waiting pick its turn ran on, to start that turn again with. */
function withoutWaitingPick(requested: CodexExecutionOptions, waiting: ModelOptions): CodexExecutionOptions {
  const { message: _message, images: _images, commandId: _command, model: _model, effort, fastMode, ...settings } = requested
  return {
    ...settings,
    deliveryIntent: "queue",
    reloadContextWindow: false,
    ...(effort && effort !== waiting.effort ? { effort } : {}),
    ...(fastMode !== undefined && fastMode !== waiting.fastMode ? { fastMode } : {}),
  }
}

/**
 * Follow a started turn to its end. A turn Codex refused its model marks the
 * thread; given `fallback`, a new turn then answers the refused one's message,
 * which Codex has already recorded, on the model the thread ran before.
 */
function watchTurn(sessionId: string, turnId: string, ran: CodexTurnModel, fallback?: CodexExecutionOptions): void {
  const completion = codexAppServer.waitForCompletion(sessionId, turnId).then(async (result): Promise<TurnResult> => {
    if (result.failure?.reason !== "model_unavailable") {
      // An interrupted or failed turn may never have reached the provider.
      if (!result.isError) acceptedModelOptions.set(sessionId, ran)
      return result
    }
    refusedModelThreads.add(sessionId)
    if (!fallback) return result
    const answered = await continueThread(sessionId, fallback).catch((error: unknown) => {
      console.warn(`[codex] session=${sessionId} turn=${turnId}: the turn answering the message Codex refused the model for did not start:`, error)
      return null
    })
    return answered?.turnId ? waitForTurn(sessionId, answered.turnId) : result
  })
  completion.catch(() => {})
  if (!fallback) return
  fallbackCompletions.set(turnKey(sessionId, turnId), completion)
  while (fallbackCompletions.size > MAX_FALLBACK_COMPLETIONS) fallbackCompletions.delete(fallbackCompletions.keys().next().value!)
}

/** Continue a thread, starting its next turn with what was picked while the last one ran. */
async function continueThread(sessionId: string, requested: CodexExecutionOptions): Promise<SendOutcome> {
  const waiting = steeredModelOptions.get(sessionId)
  const named = namedModelOptions(requested)
  const restored = !named.model && !waiting?.model && refusedModelThreads.has(sessionId) ? await modelToRestore(sessionId) : undefined
  const options = { ...requested, ...restored, ...waiting, ...named }
  const result = await continueCodexExecution(codexAppServer, sessionId, options)
  if (result.action === "started") {
    rememberThreadSettings(sessionId, options)
    steeredModelOptions.delete(sessionId)
    refusedModelThreads.delete(sessionId)
    const fallback = waiting?.model !== undefined && options.model === waiting.model ? withoutWaitingPick(requested, waiting) : undefined
    watchTurn(sessionId, result.turnId, result.turnModel, fallback)
  } else if (result.action === "steered" && Object.keys(named).length > 0) {
    steeredModelOptions.set(sessionId, { ...waiting, ...named })
  }
  return { delivery: result.action, turnId: result.turnId }
}

async function rolloutFor(sessionId: string): Promise<CodexIdentity | null> {
  const filePath = await storeFor("codex").findSessionFile(sessionId)
  return filePath ? getCodexThreadIdentity({ id: sessionId, path: filePath }) : null
}

/**
 * Wait for the rollout a start created. Codex takes no session id and does not
 * always report the path it wrote, so once it has announced its id only that
 * id's rollout will do. Until then, `scan` may recognise the rollout by
 * elimination instead — newer than the spawn, unseen before it, and carrying
 * the right cwd — for a CLI that never announces one, once the CLI has had
 * `ANNOUNCEMENT_GRACE_MS` to announce it.
 */
async function waitForRollout(
  announcedId: () => string | null,
  scan: (() => Promise<CodexIdentity | null>) | null,
  shouldStop?: () => boolean,
): Promise<CodexIdentity | null> {
  const deadline = Date.now() + SESSION_DISCOVERY_TIMEOUT_MS
  let eliminatedAt: number | null = null
  while (!shouldStop?.() && Date.now() < deadline) {
    const sessionId = announcedId()
    if (sessionId) {
      const match = await rolloutFor(sessionId)
      if (match) return match
    } else if (scan) {
      const match = await scan()
      if (match) {
        eliminatedAt ??= Date.now()
        if (Date.now() - eliminatedAt >= ANNOUNCEMENT_GRACE_MS) return match
      }
    }
    await new Promise((resolve) => setTimeout(resolve, SESSION_DISCOVERY_INTERVAL_MS))
  }
  return null
}

/** Recover the session id and rollout name from a `session_meta` stdout line. */
function identityFromMetaLine(line: string): CodexIdentity | null {
  try {
    const parsed = JSON.parse(line) as { type?: string; timestamp?: string; payload?: unknown }
    if (parsed.type !== "session_meta" || !parsed.payload || typeof parsed.payload !== "object") {
      return null
    }
    const payload = parsed.payload as { id?: unknown; timestamp?: unknown }
    const sessionId = typeof payload.id === "string" ? payload.id : ""
    const timestampText = typeof payload.timestamp === "string"
      ? payload.timestamp
      : (typeof parsed.timestamp === "string" ? parsed.timestamp : "")
    if (!sessionId || !timestampText) return null

    const timestamp = new Date(timestampText)
    if (Number.isNaN(timestamp.getTime())) return null

    const fileName = descriptor.sessionFile.name(sessionId, timestamp)
    return { sessionId, fileName, filePath: join(sessionsRoot(), fileName) }
  } catch {
    return null
  }
}

interface LegacyArgs {
  permArgs: string[]
  modelArgs: string[]
  effortArgs: string[]
  /** Everything after the model and effort flags, prompt excluded. */
  turnArgs: string[]
  /** Positional prompt, or nothing when the message was images-only and empty. */
  promptArgs: string[]
}

function legacyArgs(
  req: StartSessionRequest | SendRequest,
  imagePaths: string[],
): LegacyArgs {
  const prompt = req.message || (imagePaths.length > 0 ? CODEX_IMAGE_ONLY_PROMPT : "")
  return {
    permArgs: descriptor.launchArgs.permissions(req.permissions),
    modelArgs: descriptor.launchArgs.model(req.model),
    effortArgs: descriptor.launchArgs.effort(req.effort),
    turnArgs: [
      ...(req.contextWindowTokens != null ? ["-c", `model_context_window=${req.contextWindowTokens}`] : []),
      ...descriptor.launchArgs.fastTier(req.fastMode),
      ...imagePaths.flatMap((filePath) => ["-i", filePath]),
    ],
    promptArgs: prompt ? [prompt] : [],
  }
}

function trackLegacySession(sessionId: string, session: PersistentSession): void {
  persistentSessions.set(sessionId, session)
  activeProcesses.set(sessionId, session.proc)
}

function newLegacySession(proc: ChildProcess, jsonlPath: string | null): PersistentSession {
  return { agentKind: "codex", proc, onResult: null, dead: false, jsonlPath }
}

/** Prefer the path the app-server reported; fall back to finding the thread's own rollout. */
async function resolveStartedIdentity(thread: CodexThread): Promise<CodexIdentity> {
  const direct = getCodexThreadIdentity(thread)
  if (direct) return direct

  const discovered = await waitForRollout(() => thread.id, null)
  if (discovered) return discovered
  throw new Error(`Codex created thread ${thread.id} but did not provide a rollout path`)
}

/**
 * Spawn `codex exec` and resolve once the session it created can be named.
 *
 * Two things race to identify it: the `session_meta` line on stdout, and the
 * filesystem scan. Whichever lands first wins, because older CLIs emit only one
 * of them — though a scan defers to an id the CLI announces in time.
 */
async function startLegacy(
  req: StartSessionRequest,
  knownPaths: Set<string>,
): Promise<StartedSession> {
  await beforeFirstTurn(req, { cwd: req.cwd })
  const connections = await processConnections(null, () => configuredMcpServers(codexAppServer, req.cwd))
  const imagePaths = await writeTempImageFiles(req.images)
  const args = legacyArgs(req, imagePaths)
  const startedAt = Date.now()

  const cli = resolveAgentCommand(descriptor.binName, [
    "exec",
    "--json",
    ...(req.worktreeName ? ["--enable", "worktrees", "--worktree"] : []),
    ...args.permArgs,
    ...args.modelArgs,
    ...args.effortArgs,
    ...args.turnArgs,
    ...connections.args,
    ...args.promptArgs,
  ])
  const child = spawn(cli.command, cli.args, {
    cwd: req.cwd,
    // The session id only arrives once the CLI reports it, which is after the
    // env is fixed; the resume path below spawns with the real one.
    env: { ...cogpitAgentEnv(process.env, NO_COGPIT_SESSION), ...connections.env },
    stdio: ["ignore", "pipe", "pipe"],
    ...cli.spawnOptions,
  })

  const session = newLegacySession(child, null)
  let stderr = ""
  child.stderr?.on("data", (data: Buffer) => { stderr += data.toString() })

  return new Promise<StartedSession>((resolve, reject) => {
    let settled = false
    let sessionId: string | null = null
    let announcedId: string | null = null
    // Reported as soon as the CLI prints it, so a start that fails afterwards
    // still names its session. A rollout recognised only by elimination could
    // be another start's in the same cwd, so it never is.
    const announce = (id: string) => {
      if (id === announcedId) return
      announcedId = id
      connections.bind(id)
      // The start is over once its transcript was found: its gate does not open again.
      if (!settled) reportSessionId(req, id)
    }
    const discovery = waitForRollout(
      () => announcedId,
      // A worktree session records its checkout as its cwd, so the requested one cannot recognise it.
      req.worktreeName ? null : () => findNewestCodexSessionForCwd(req.cwd, knownPaths, startedAt),
      () => settled,
    )
    const stdoutLines: string[] = []
    // Stdout past the initial-content cap is never sent; the transcript, read under the same cap, is sent instead.
    let stdoutBytes = 0

    const succeed = async (identity: CodexIdentity, initialContent?: string) => {
      if (settled) return
      settled = true
      sessionId = identity.sessionId
      session.jsonlPath = identity.filePath
      if (!session.dead) trackLegacySession(identity.sessionId, session)

      let content = initialContent?.trim() ? initialContent : undefined
      if (!content) {
        try {
          content = await readInitialContent(identity.filePath)
        } catch {
          // The client polls for it.
        }
      }
      const worktreeIdentity = req.worktreeName
        ? await storeFor("codex").readIdentity(identity.filePath).catch(() => null)
        : null
      if (req.worktreeName && !worktreeIdentity?.cwd) {
        reject(new AgentRuntimeError(409, "SESSION_UNCONFIRMED", "The native worktree directory is not available yet. Inspect the retained session before retrying."))
        return
      }
      resolve({
        sessionId: identity.sessionId,
        dirName: worktreeIdentity?.cwd ? descriptor.dirName.encode(worktreeIdentity.cwd) : req.dirName,
        cwd: worktreeIdentity?.cwd ?? req.cwd,
        fileName: identity.fileName,
        filePath: identity.filePath,
        initialContent: content,
      })
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      reject(new AgentRuntimeError(500, "SPAWN_FAILED", message))
    }

    const reader = createInterface({ input: child.stdout! })
    reader.on("line", (line: string) => {
      if (stdoutLines.length < MAX_INITIAL_STDOUT_LINES && stdoutBytes <= INITIAL_CONTENT_LIMIT) {
        stdoutBytes += Buffer.byteLength(line) + 1
        if (stdoutBytes > INITIAL_CONTENT_LIMIT) stdoutLines.length = 0
        else stdoutLines.push(line)
      }
      // Read even once its transcript was found first: the id the CLI itself reports is the one to go by.
      try {
        const event = JSON.parse(line)
        if (event.type === "thread.started" && typeof event.thread_id === "string") announce(event.thread_id)
      } catch { /* ignore non-JSON diagnostics */ }
      const identity = identityFromMetaLine(line)
      if (identity) announce(identity.sessionId)
      if (!identity || settled) return
      void succeed(identity, stdoutBytes > INITIAL_CONTENT_LIMIT ? undefined : stdoutLines.join("\n"))
    })

    void discovery.then((match) => {
      if (!match) return
      if (sessionId === match.sessionId) session.jsonlPath = match.filePath
      void succeed(match)
    })

    child.on("close", async (code) => {
      session.dead = true
      await cleanupTempFiles(imagePaths)
      if (sessionId) {
        activeProcesses.delete(sessionId)
        persistentSessions.delete(sessionId)
      }
      if (settled) return
      if (code === 0) {
        const match = await discovery
        if (match) {
          await succeed(match)
          return
        }
      }
      fail(stderr.trim() || `${descriptor.binName} exited with code ${code}`)
    })

    child.on("error", async (error: NodeJS.ErrnoException) => {
      session.dead = true
      await cleanupTempFiles(imagePaths)
      fail(friendlySpawnError(error, "codex"))
    })
  })
}

/**
 * Resume a session through `codex exec resume`, reporting the turn's outcome on
 * the promise. The CLI has no result message, so the exit code is translated:
 * a signal kill is a user-requested stop, not a failure.
 */
async function sendLegacy(
  sessionId: string,
  req: SendRequest & { cwd: string },
): Promise<SendOutcome> {
  const connections = await processConnections(sessionId, () => configuredMcpServers(codexAppServer, req.cwd))
  const imagePaths = await writeTempImageFiles(req.images)
  const args = legacyArgs(req, imagePaths)

  const cli = resolveAgentCommand(descriptor.binName, [
    "exec",
    ...args.permArgs,
    "resume",
    "--json",
    ...args.modelArgs,
    ...args.effortArgs,
    ...args.turnArgs,
    ...connections.args,
    sessionId,
    ...args.promptArgs,
  ])
  const child = spawn(cli.command, cli.args, {
    cwd: req.cwd,
    env: { ...cogpitAgentEnv(process.env, sessionId), ...connections.env },
    stdio: ["ignore", "pipe", "pipe"],
    ...cli.spawnOptions,
  })

  const session = newLegacySession(child, req.filePath ?? null)
  trackLegacySession(sessionId, session)

  child.stdout?.on("data", () => {})
  let stderr = ""
  child.stderr?.on("data", (data: Buffer) => { stderr += data.toString() })

  const completion = new Promise<TurnResult>((resolve) => {
    session.onResult = (result) => {
      session.onResult = null
      // A queued message's request is answered already, so the chat hears of the failure here.
      if (req.commandId && result.is_error && result.result) publishError(sessionId, result.result)
      resolve({
        isError: result.is_error === true,
        message: result.result,
      })
    }
  })

  const finish = async () => {
    await cleanupTempFiles(imagePaths)
    activeProcesses.delete(sessionId)
    persistentSessions.delete(sessionId)
  }

  child.on("close", async (code) => {
    session.dead = true
    await finish()
    // 143/137 are SIGTERM/SIGKILL: the user stopped the turn, which is not an
    // error to report back to them.
    const wasKilled = code === null || code === 143 || code === 137
    session.onResult?.({
      type: "result",
      subtype: wasKilled || code === 0 ? "success" : "error",
      is_error: !(wasKilled || code === 0),
      result: wasKilled || code === 0
        ? undefined
        : stderr.trim() || `${descriptor.binName} exited with code ${code}`,
    })
  })

  child.on("error", async (error: NodeJS.ErrnoException) => {
    session.dead = true
    await finish()
    session.onResult?.({
      type: "result",
      is_error: true,
      result: friendlySpawnError(error, "codex"),
    })
  })

  return { delivery: "started", completion }
}

// ── Approvals ───────────────────────────────────────────────────────────────

/** Keystrokes with the control characters drawn, so Enter and Ctrl-C can be seen before they are approved. */
function visibleKeystrokes(chars: string): string {
  return Array.from(chars, (char) => {
    const code = char.charCodeAt(0)
    if (char === "\n" || char === "\r") return "⏎"
    if (code === 127) return "^?"
    return code < 32 ? `^${String.fromCharCode(code + 64)}` : char
  }).join("")
}

/**
 * Typing into a terminal that is already running. Codex phrases it as a
 * `write_stdin` command, which read as a new command about to be launched.
 */
function terminalInputApproval(approval: CodexApproval, sessionId: string): PendingApproval {
  const terminal = readTerminalInput(approval.command)
  return {
    sessionId,
    requestId: String(approval.requestId),
    toolName: "write_stdin",
    input: terminal
      ? { chars: visibleKeystrokes(terminal.input), session_id: terminal.processId }
      : { ...(approval.command && { command: approval.command }) },
    toolUseId: approval.itemId ?? String(approval.requestId),
    title: "Send input to a running terminal",
    displayName: "Terminal input",
    description: terminal ? `Terminal session ${terminal.processId}` : undefined,
    decisionReason: approval.reason,
    blockedPath: approval.cwd,
    timestamp: approval.requestedAt,
    availableDecisions: [...approval.availableDecisions],
  }
}

const MAX_SHOWN_ARGUMENTS = 300

/**
 * The elicitation names the server and, at best, a display title for the tool;
 * only Codex's own question is sure to say which tool it is, so it leads.
 */
function mcpToolCallApproval(
  approval: CodexApproval,
  toolCall: McpToolCallRequest,
  sessionId: string,
): PendingApproval {
  const shownArguments = toolCall.toolParams && JSON.stringify(toolCall.toolParams)
  return {
    sessionId,
    requestId: String(approval.requestId),
    toolName: [toolCall.connectorName ?? toolCall.serverName, toolCall.toolTitle]
      .filter(Boolean)
      .join(": "),
    input: {
      message: toolCall.message,
      ...(toolCall.toolParams && { arguments: toolCall.toolParams }),
    },
    // The tool summary of this input is the question alone; a list must also
    // show what the call would be sent with.
    summary: [
      toolCall.message,
      shownArguments && (shownArguments.length > MAX_SHOWN_ARGUMENTS
        ? `${shownArguments.slice(0, MAX_SHOWN_ARGUMENTS - 1)}…`
        : shownArguments),
    ].filter(Boolean).join(" · "),
    toolUseId: String(approval.requestId),
    title: "Run MCP tool",
    displayName: "MCP tool call",
    description: toolCall.toolDescription,
    timestamp: approval.requestedAt,
    availableDecisions: [...approval.availableDecisions],
  }
}

/**
 * Present a Codex approval as a tool call.
 *
 * The permission bar renders tool calls, and Codex asks about commands and file
 * writes rather than tools, so a plausible tool name is synthesised for each
 * request kind.
 */
export function normalizeCodexApproval(
  approval: CodexApproval,
  sessionId = approval.threadId,
): PendingApproval {
  if (approval.mcpToolCall) return mcpToolCallApproval(approval, approval.mcpToolCall, sessionId)
  if (approval.kind === "writeStdin") return terminalInputApproval(approval, sessionId)

  const command = approval.kind === "commandExecution"
  const network = asRecord(approval.networkApprovalContext)
  const networkHost = network && typeof network.host === "string" ? network.host : null
  const networkProtocol = network && typeof network.protocol === "string"
    ? network.protocol.replace(/:$/, "")
    : "https"
  const networkPort = network && (typeof network.port === "number" || typeof network.port === "string")
    ? `:${String(network.port)}`
    : ""

  const input: Record<string, unknown> = {}
  if (command) {
    if (approval.command) input.command = approval.command
    if (approval.cwd) input.cwd = approval.cwd
    if (network) input.networkApprovalContext = network
    if (networkHost) input.url = `${networkProtocol}://${networkHost}${networkPort}`
    for (const field of [
      "commandActions",
      "additionalPermissions",
      "proposedExecpolicyAmendment",
      "proposedNetworkPolicyAmendments",
    ]) {
      if (approval.params[field] !== undefined) input[field] = approval.params[field]
    }
  } else {
    if (approval.grantRoot) input.file_path = approval.grantRoot
    if (approval.params.changes !== undefined) input.changes = approval.params.changes
  }
  if (approval.reason) input.reason = approval.reason

  const networkRequest = command && networkHost !== null
  return {
    sessionId,
    requestId: String(approval.requestId),
    toolName: networkRequest ? "WebFetch" : command ? "Bash" : "Write",
    input,
    toolUseId: approval.itemId ?? String(approval.requestId),
    title: networkRequest
      ? "Allow network access"
      : command
        ? "Run command"
        : "Apply file changes",
    displayName: networkRequest
      ? "Network access"
      : command
        ? "Command execution"
        : "File change",
    description: approval.reason,
    decisionReason: approval.reason,
    blockedPath: command ? approval.cwd : approval.grantRoot,
    timestamp: approval.requestedAt,
    availableDecisions: [...approval.availableDecisions],
  }
}

function unavailableDecision(
  approval: CodexApproval,
  decision: ApprovalDecision,
): AgentRuntimeError {
  return new AgentRuntimeError(
    400,
    "CODEX_APPROVAL_DECISION_UNAVAILABLE",
    `Decision '${decision}' is not available for this approval request`,
    {
      requestId: String(approval.requestId),
      availableDecisions: approval.availableDecisions,
    },
  )
}

function approvalFailure(error: unknown): AgentRuntimeError {
  return new AgentRuntimeError(
    502,
    "CODEX_APPROVAL_FAILED",
    error instanceof Error ? error.message : "Failed to resolve Codex approval request",
  )
}

/**
 * Render answers as the message that carries them back to the thread.
 *
 * The question text is repeated only for a multi-question answer: alone it is
 * the message directly above, and quoting it back reads as an echo.
 */
function formatQuestionAnswer(
  pending: CodexAsyncQuestion,
  answers: UserQuestionAnswers,
): string {
  const values = typeof answers === "string" ? [answers] : Array.isArray(answers) ? answers : pending.questions.map((question) => answers[question.question])
  if (values.length !== pending.questions.length || values.some((answer) => typeof answer !== "string" || !answer.trim()) || (!Array.isArray(answers) && typeof answers === "object" && Object.keys(answers).some((key) => !pending.questions.some((question) => question.question === key)))) throw new AgentRuntimeError(400, "INVALID_RESPONSE", "Answer every question once, using its question text as the key")
  return values.length === 1 ? values[0]!.trim() : values.map((answer, index) => `${pending.questions[index]!.question}\n${answer.trim()}`).join("\n\n")
}

// ── Runtime snapshot ────────────────────────────────────────────────────────

type RuntimeSection =
  | "account"
  | "usage"
  | "rateLimits"
  | "experimentalFeatures"
  | "permissionProfiles"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function bestEffort(promise: Promise<unknown>): Promise<{ value: unknown; error?: string }> {
  try {
    return { value: await promise }
  } catch (error) {
    return { value: null, error: errorMessage(error) }
  }
}

function readString(object: JsonObject, key: string): string | null {
  const value = object[key]
  return typeof value === "string" ? value : null
}

function runtimeVersion(initialize: InitializeResult): string | null {
  const explicit = readString(initialize, "version")
  if (explicit) return explicit
  const userAgent = readString(initialize, "userAgent")
  if (!userAgent) return null
  return (
    userAgent.match(/(?:codex(?:-cli|_cli_rs)?)[/ ]v?([\w.-]+)/i)?.[1]
    ?? userAgent.match(/^[^/\s]+\/v?([\w.-]+)/)?.[1]
    ?? userAgent
  )
}

async function describeCodexRuntime(): Promise<unknown> {
  let initialize: InitializeResult
  try {
    initialize = await codexAppServer.start()
  } catch (error) {
    return {
      available: false,
      version: null,
      userAgent: null,
      capabilities: null,
      account: null,
      usage: null,
      rateLimits: null,
      experimentalFeatures: null,
      permissionProfiles: null,
      errors: { runtime: errorMessage(error) },
    }
  }

  const sectionNames: RuntimeSection[] = [
    "account",
    "usage",
    "rateLimits",
    "experimentalFeatures",
    "permissionProfiles",
  ]
  const results = await Promise.all([
    bestEffort(codexAppServer.call("account/read", { refreshToken: false })),
    bestEffort(codexAppServer.call("account/usage/read")),
    bestEffort(codexAppServer.call("account/rateLimits/read")),
    bestEffort(codexAppServer.call("experimentalFeature/list", {})),
    bestEffort(codexAppServer.call("permissionProfile/list", {})),
  ])
  const sections: Record<RuntimeSection, unknown> = {
    account: null,
    usage: null,
    rateLimits: null,
    experimentalFeatures: null,
    permissionProfiles: null,
  }
  const errors: Partial<Record<RuntimeSection, string>> = {}
  results.forEach((result, index) => {
    const name = sectionNames[index]
    sections[name] = result.value
    if (result.error) errors[name] = result.error
  })

  return {
    available: true,
    version: runtimeVersion(initialize),
    userAgent: readString(initialize, "userAgent"),
    capabilities: {
      experimentalApi: CODEX_CLIENT_CAPABILITIES.experimentalApi,
      platformFamily: initialize.platformFamily ?? null,
      platformOs: initialize.platformOs ?? null,
      codexHome: initialize.codexHome ?? null,
    },
    ...sections,
    errors,
  }
}

// ── The adapter ─────────────────────────────────────────────────────────────

export const codexRuntime: AgentRuntime = {
  kind: "codex",
  descriptor,

  async start(req) {
    req.signal?.throwIfAborted()
    req = await prepareManagedWorktree(req)
    validateContextWindow(req.contextWindowTokens)
    const knownPaths = new Set(
      (await storeFor("codex").listSessionFiles()).map((file) => file.filePath),
    )
    if (req.worktreeName) return startLegacy(req, knownPaths)
    let threadStarted = false
    try {
      const options = { ...executionOptions(req), beforeFirstTurn: (identity: { sessionId?: string; cwd: string }) => beforeFirstTurn(req, identity) }
      const started = await startCodexExecution(codexAppServer, options, (threadId) => {
        threadStarted = true
        reportSessionId(req, threadId)
      })
      const identity = await resolveStartedIdentity(started.thread)
      rememberThreadSettings(identity.sessionId, options)
      watchTurn(identity.sessionId, started.turnId, started.turnModel)
      let initialContent: string | undefined
      try {
        initialContent = await readInitialContent(identity.filePath)
      } catch {
        // The rollout can be materialized just after turn/start is accepted.
      }
      const initializedCwd = typeof started.thread.cwd === "string" ? started.thread.cwd : req.cwd
      return {
        sessionId: identity.sessionId,
        dirName: descriptor.dirName.encode(initializedCwd),
        cwd: initializedCwd,
        fileName: identity.fileName,
        filePath: identity.filePath,
        initialContent,
      }
    } catch (error) {
      // Once the app-server has created the thread, that thread is the session;
      // falling back to the CLI would start a second one.
      if (isStartupFailure(error)) throw error
      if (threadStarted || !isCodexAppServerUnavailable(error)) {
        throw new AgentRuntimeError(
          500,
          "INTERNAL_ERROR",
          error instanceof Error ? error.message : "Failed to start Codex thread",
        )
      }
    }
    return startLegacy(req, knownPaths)
  },

  async send(sessionId, req) {
    if (isSessionStarting(sessionId)) return { delivery: "busy" }
    validateContextWindow(req.contextWindowTokens)
    const legacy = persistentSessions.get(sessionId)
    if (legacy && !legacy.dead) {
      // The pre-app-server CLI runs one turn per process and takes no input
      // while it does, so a concurrent send has nowhere to go.
      return { delivery: "busy" }
    }

    const cwd = await resolveSessionCwd(req.cwd, req.filePath)
    try {
      const options = executionOptions({ ...req, cwd })
      const previous = rememberedSettings.get(sessionId)
      options.reloadContextWindow = req.contextWindowTokens !== undefined
        && (!previous || req.contextWindowTokens !== previous.contextWindowTokens)
      return await continueThread(sessionId, options)
    } catch (error) {
      if (!isCodexAppServerUnavailable(error)) {
        throw new AgentRuntimeError(
          500,
          "INTERNAL_ERROR",
          error instanceof Error ? error.message : "Codex failed to accept the message",
        )
      }
    }
    if (req.onlyWhileRunning) return { delivery: "busy" }
    return sendLegacy(sessionId, { ...req, cwd })
  },

  async interrupt(sessionId) {
    const turnId = codexAppServer.getActiveTurnId(sessionId)
    if (!turnId) return false
    await codexAppServer.interruptTurn(sessionId, turnId)
    return true
  },

  waitForCompletion: waitForTurn,

  async stop(sessionId) {
    let stopped = false
    const turnId = codexAppServer.getActiveTurnId(sessionId)
    if (turnId) {
      try {
        await codexAppServer.interruptTurn(sessionId, turnId)
        stopped = true
      } catch {
        // Fall through to the legacy process controls: this keeps stop working
        // with older CLIs and across app-server restarts.
      }
    }
    return terminateTrackedSession(sessionId) || stopped
  },

  async stopAll() {
    // Turn-level, not session-level: interrupting leaves each thread resumable,
    // and the list includes sub-agent turns the parent thread does not own.
    const turns = codexAppServer.listActiveTurns()
    const results = await Promise.allSettled(
      turns.map(({ threadId, turnId }) => codexAppServer.interruptTurn(threadId, turnId)),
    )
    const stopped = results.filter((result) => result.status === "fulfilled").length
    return { stopped, failed: results.length - stopped }
  },

  async deleteSession(sessionId, filePath) {
    terminateTrackedSession(sessionId)
    await unlink(filePath)
    rememberedSettings.delete(sessionId)
    steeredModelOptions.delete(sessionId)
    acceptedModelOptions.delete(sessionId)
    refusedModelThreads.delete(sessionId)
    codexQuestions.clear(sessionId)
  },

  activity(sessionId) {
    const active = codexAppServer.getActiveTurnId(sessionId) !== undefined
    const legacy = persistentSessions.get(sessionId)
    return {
      live: active || Boolean(legacy && !legacy.dead),
      running: active || activeProcesses.has(sessionId),
      agentsRunning: codexAppServer.hasActiveDescendantTurn(sessionId),
    }
  },

  hasSession(sessionId) {
    return codexAppServer.getActiveTurnId(sessionId) !== undefined
      || codexAppServer.listApprovalThreadIds().includes(sessionId)
      || persistentSessions.get(sessionId)?.agentKind === "codex"
  },

  listActive() {
    return codexAppServer
      .listActiveTurns()
      .map(({ threadId, turnId }) => ({ sessionId: threadId, turnId }))
  },

  listPendingApprovals(sessionId) {
    const threadIds = sessionId === undefined
      ? codexAppServer.listApprovalThreadIds()
      : [sessionId]
    return threadIds.flatMap((threadId) =>
      codexAppServer
        .listPendingApprovals(threadId)
        .map((approval) => normalizeCodexApproval(approval, threadId)),
    )
  },

  async respondToApproval(sessionId, requestId, decision) {
    const approval = codexAppServer
      .listPendingApprovals(sessionId)
      .find((candidate) => String(candidate.requestId) === requestId)
    if (!approval) return false
    if (!approval.availableDecisions.includes(decision)) {
      throw unavailableDecision(approval, decision)
    }
    try {
      await codexAppServer.respondApproval(approval, decision)
    } catch (error) {
      throw approvalFailure(error)
    }
    return true
  },

  async respondToAllApprovals(sessionId, decision) {
    const pending = codexAppServer.listPendingApprovals(sessionId)
    if (pending.length === 0) return []

    // Validate the whole batch before answering any of it, so a request that
    // cannot take this decision fails the call instead of quietly getting a
    // different one.
    const planned = pending.map((approval) => {
      const chosen = selectAvailableDecision(approval.availableDecisions, decision)
      if (!chosen) throw unavailableDecision(approval, decision)
      return { approval, decision: chosen }
    })
    try {
      await Promise.all(
        planned.map(({ approval, decision: chosen }) =>
          codexAppServer.respondApproval(approval, chosen),
        ),
      )
    } catch (error) {
      throw approvalFailure(error)
    }
    return pending.map((approval) => resolvedApproval(normalizeCodexApproval(approval)))
  },

  listPendingQuestions(sessionId) {
    return codexQuestions.list(sessionId).map((question) => ({
      sessionId: question.threadId,
      toolUseId: question.itemId,
      askedAt: question.askedAt,
      questions: question.questions,
    }))
  },

  /**
   * The answer is a message: Codex's async questions carry no reply channel of
   * their own, and the thread reads the next message as the answer. Sent with
   * the thread's remembered settings, `send` steers a turn that is still
   * running and starts one otherwise, which is exactly the two cases a
   * question can be answered in.
   */
  async answerQuestion(sessionId, questionId, answers) {
    const pending = codexQuestions
      .list(sessionId)
      .find((question) => question.itemId === questionId)
    if (!pending) return null

    const message = formatQuestionAnswer(pending, answers)
    if (!message) {
      throw new AgentRuntimeError(
        400,
        "INVALID_REQUEST",
        "answers must contain an answer to the pending question",
      )
    }

    return {
      message: { ...rememberedSettings.get(sessionId), ...steeredModelOptions.get(sessionId), message },
      durableQuestion: { instanceId: process.env.COGPIT_AGENT_INSTANCE_ID ?? "default", sessionId, requestId: questionId },
      onDelivered: () => codexQuestions.resolve(sessionId, questionId, `legacy-answer-${questionId}`),
    }
  },

  listModels: fetchCodexModels,

  // token_count events are appended to the rollout live, so nothing is
  // outstanding while a turn runs.
  async liveUsageRecords() {
    return []
  },

  async fork() {
    throw new AgentRuntimeError(400, "FORK_UNSUPPORTED", "Sessions branch by copying the rollout")
  },

  describeRuntime() {
    return describeCodexRuntime()
  },

  shutdown() {
    rememberedSettings.clear()
    steeredModelOptions.clear()
    acceptedModelOptions.clear()
    refusedModelThreads.clear()
    fallbackCompletions.clear()
    return codexAppServer.shutdown()
  },
}
