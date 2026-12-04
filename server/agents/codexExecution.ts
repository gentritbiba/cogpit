import { isAbsolute, relative, resolve, sep } from "node:path"
import {
  CodexAppServerError,
  CodexAppServerRpcError,
  type CodexThread,
  type JsonObject,
  type ThreadResponse,
  type TurnResponse,
  type TurnSteerResponse,
  type UserInput,
} from "./codexAppServer"
import { descriptorFor, type PermissionsConfig } from "../../shared/session/agent-descriptors"
import { storeFor } from "."
import { codexSessionConfig } from "./codexSessionConfig"
import { connectionsForAgent, type AgentConnections } from "../connections/launches"
import { pluginSkillContext } from "../plugins/skillContext"
import { uncompressedTranscriptName } from "./transcriptFile"

export interface CodexExecutionClient {
  start(): Promise<unknown>
  startThread(params?: JsonObject): Promise<ThreadResponse>
  resumeThread(threadId: string, options?: JsonObject): Promise<ThreadResponse>
  startTurn(params: JsonObject & { threadId: string; input: UserInput[] }): Promise<TurnResponse>
  steerTurn(
    threadId: string,
    input: UserInput[],
    expectedTurnId?: string,
  ): Promise<TurnSteerResponse>
  interruptTurn(threadId: string, turnId?: string): Promise<JsonObject>
  getActiveTurnId(threadId: string): string | undefined
  call<T = unknown>(method: string, params?: unknown): Promise<T>
}

export interface CodexImageInput {
  data: string
  mediaType: string
}

export interface CodexExecutionOptions {
  onlyWhileRunning?: boolean
  deliveryIntent?: "queue" | "steer" | "restart"
  commandId?: string
  message?: string
  images?: CodexImageInput[]
  cwd: string
  permissions?: PermissionsConfig
  model?: string
  effort?: string
  contextWindowTokens?: number | null
  fastMode?: boolean
  beforeFirstTurn?: (identity: { sessionId?: string; cwd: string; nativeWorktree?: boolean }) => Promise<void>
  reloadContextWindow?: boolean
}

export interface CodexThreadIdentity {
  sessionId: string
  fileName: string
  filePath: string
}

/** The model, effort and speed a turn started with: what the send named, else what the thread reported. */
export interface CodexTurnModel {
  model?: string
  effort?: string
  fastMode?: boolean
}

export type CodexContinuationResult =
  | { action: "started"; threadId: string; turnId: string; turnModel: CodexTurnModel }
  | { action: "steered"; threadId: string; turnId: string }
  | { action: "busy"; threadId: string; turnId?: string }

type ApprovalPolicy = "on-request" | "never"
type SandboxMode = "workspace-write" | "read-only" | "danger-full-access"

export interface CodexAccessSettings {
  approvalPolicy: ApprovalPolicy
  sandbox: SandboxMode
  approvalsReviewer: "user" | "auto_review"
}

class CodexCompatibilityUnavailableError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
    this.name = "CodexCompatibilityUnavailableError"
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

/** Translate Cogpit's access picker into Codex's native thread policy. */
export function buildCodexAccessSettings(
  permissions?: PermissionsConfig,
): CodexAccessSettings {
  switch (permissions?.mode) {
    case "bypassPermissions":
      return { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" }
    case "plan":
      return { approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" }
    case "auto":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" }
    default:
      return { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" }
  }
}

function sandboxPolicy(mode: SandboxMode): JsonObject {
  if (mode === "danger-full-access") return { type: "dangerFullAccess" }
  if (mode === "read-only") return { type: "readOnly", networkAccess: false }
  return {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  }
}

/**
 * The tier a fast-mode request asks this connection for. `null` clears a tier
 * the thread already carries; `undefined` leaves it untouched.
 *
 * The value comes from the descriptor, which records that this transport and a
 * spawned `codex exec` were given different spellings for the same request.
 */
function serviceTier(fastMode: boolean | undefined): string | null | undefined {
  if (fastMode === true) return descriptorFor("codex").serviceTier?.appServerValue ?? null
  if (fastMode === false) return null
  return undefined
}

export function buildCodexUserInput(
  message?: string,
  images?: CodexImageInput[],
): UserInput[] {
  const input: UserInput[] = []
  if (message?.trim()) {
    input.push({ type: "text", text: message, text_elements: [] })
  }
  for (const image of Array.isArray(images) ? images : []) {
    if (!image || typeof image.data !== "string" || !image.data) continue
    const mediaType = nonEmpty(image.mediaType) ?? "image/png"
    const url = image.data.startsWith("data:")
      ? image.data
      : `data:${mediaType};base64,${image.data}`
    input.push({ type: "image", url })
  }
  return input
}

// A loaded thread keeps the MCP servers it was loaded with, so the revision of
// each thread's connections is remembered to reload it once they change.
const loadedConnections = new Map<string, string | null>()
/** Whether any thread was ever given some, which its child threads are loaded with. */
let anyGiven = false

async function threadSettings(client: CodexExecutionClient, options: CodexExecutionOptions, connections: AgentConnections | null, sessionId?: string): Promise<JsonObject> {
  const settings: JsonObject = { cwd: options.cwd }
  if (!sessionId || options.permissions) {
    Object.assign(settings, buildCodexAccessSettings(options.permissions))
  }
  const model = nonEmpty(options.model)
  if (model) settings.model = model
  const tier = serviceTier(options.fastMode)
  if (tier !== undefined) settings.serviceTier = tier
  if (connections) anyGiven = true
  const config: JsonObject = { ...await codexSessionConfig(client, options.cwd, sessionId, connections) }
  const instructions = await pluginSkillContext(options.cwd)
  if (instructions) config.developer_instructions = [config.developer_instructions, instructions].filter(Boolean).join("\n\n")
  if (options.contextWindowTokens != null) {
    config.model_context_window = options.contextWindowTokens
  }
  if (Object.keys(config).length > 0 || options.reloadContextWindow) settings.config = config
  return settings
}

function startedTurnModel(options: CodexExecutionOptions, thread: ThreadResponse): CodexTurnModel {
  const model = nonEmpty(options.model) ?? nonEmpty(thread.model)
  const effort = nonEmpty(options.effort) ?? nonEmpty(thread.reasoningEffort)
  const tier = thread.serviceTier
  const fastMode = options.fastMode ?? (typeof tier === "string" ? tier === serviceTier(true) : tier === null ? false : undefined)
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
  }
}

function turnSettings(options: CodexExecutionOptions, isResume = false): JsonObject {
  const settings: JsonObject = { cwd: options.cwd }
  if (!isResume || options.permissions) {
    const access = buildCodexAccessSettings(options.permissions)
    settings.approvalPolicy = access.approvalPolicy
    settings.approvalsReviewer = access.approvalsReviewer
    settings.sandboxPolicy = sandboxPolicy(access.sandbox)
  }
  const model = nonEmpty(options.model)
  const effort = nonEmpty(options.effort)
  const tier = serviceTier(options.fastMode)
  if (model) settings.model = model
  if (effort) settings.effort = effort
  if (tier !== undefined) settings.serviceTier = tier
  return settings
}

function activeTurnFromThread(thread: CodexThread): string | undefined {
  const turns = Array.isArray(thread.turns) ? thread.turns : []
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]
    if (
      turn
      && typeof turn === "object"
      && typeof turn.id === "string"
      && turn.status === "inProgress"
    ) {
      return turn.id
    }
  }
  return undefined
}

function isInitializationUnavailable(error: unknown): boolean {
  if (error instanceof CodexAppServerRpcError) return error.code === -32601
  if (error instanceof CodexAppServerError) return true
  if (typeof error !== "object" || error === null) return false
  const code = "code" in error ? String(error.code) : ""
  const message = "message" in error ? String(error.message) : ""
  return code === "ENOENT"
    || /app-server.*(?:unavailable|not found|unknown|unsupported|exited|failed|timed out)/i.test(message)
}

async function ensureCodexAppServer(client: CodexExecutionClient): Promise<void> {
  try {
    await client.start()
  } catch (error) {
    if (isInitializationUnavailable(error)) {
      throw new CodexCompatibilityUnavailableError(error)
    }
    throw error
  }
}

export async function startCodexExecution(
  client: CodexExecutionClient,
  options: CodexExecutionOptions,
  onThreadStarted?: (threadId: string) => void,
): Promise<{ thread: CodexThread; turnId: string; turnModel: CodexTurnModel }> {
  await ensureCodexAppServer(client)
  const input = buildCodexUserInput(options.message, options.images)
  const connections = connectionsForAgent("codex", null)
  const response = await client.startThread(await threadSettings(client, options, connections))
  connections?.bind(response.thread.id)
  loadedConnections.set(response.thread.id, connections?.revision ?? null)
  onThreadStarted?.(response.thread.id)
  await options.beforeFirstTurn?.({ sessionId: response.thread.id, cwd: typeof response.thread.cwd === "string" ? response.thread.cwd : options.cwd })
  const turn = await client.startTurn({
    threadId: response.thread.id,
    input,
    ...(options.commandId ? { clientUserMessageId: options.commandId } : {}),
    ...turnSettings(options),
  })
  return { thread: response.thread, turnId: turn.turn.id, turnModel: startedTurnModel(options, response) }
}

export async function continueCodexExecution(
  client: CodexExecutionClient,
  threadId: string,
  options: CodexExecutionOptions,
): Promise<CodexContinuationResult> {
  await ensureCodexAppServer(client)
  const input = buildCodexUserInput(options.message, options.images)
  const knownTurnId = client.getActiveTurnId(threadId)

  if (knownTurnId) {
    if (options.deliveryIntent === "queue") return { action: "busy", threadId, turnId: knownTurnId }
    const steered = await client.steerTurn(threadId, input, knownTurnId)
    return { action: "steered", threadId, turnId: steered.turnId }
  }

  if (options.onlyWhileRunning) return { action: "busy", threadId }

  const connections = connectionsForAgent("codex", threadId)
  const revision = connections?.revision ?? null
  // A thread of unknown revision may be loaded by its parent; one that is not loaded takes no harm.
  const connectionsChanged = loadedConnections.has(threadId) ? loadedConnections.get(threadId) !== revision : revision !== null || anyGiven
  if (options.reloadContextWindow || connectionsChanged) {
    await client.call("thread/unsubscribe", { threadId })
  }
  const resumed = await client.resumeThread(threadId, {
    ...await threadSettings(client, options, connections, threadId),
  })
  const resumedThreadId = resumed.thread.id || threadId
  loadedConnections.set(resumedThreadId, revision)
  const activeTurnId = client.getActiveTurnId(resumedThreadId)
    ?? activeTurnFromThread(resumed.thread)

  if (activeTurnId) {
    if (options.deliveryIntent === "queue") return { action: "busy", threadId: resumedThreadId, turnId: activeTurnId }
    const steered = await client.steerTurn(resumedThreadId, input, activeTurnId)
    return {
      action: "steered",
      threadId: resumedThreadId,
      turnId: steered.turnId,
    }
  }

  const turn = await client.startTurn({
    threadId: resumedThreadId,
    input,
    ...(options.commandId ? { clientUserMessageId: options.commandId } : {}),
    ...turnSettings(options, true),
  })
  return {
    action: "started",
    threadId: resumedThreadId,
    turnId: turn.turn.id,
    turnModel: startedTurnModel(options, resumed),
  }
}

/** Return a browser-safe nested filename only for rollout paths in CODEX_HOME. */
export function getCodexThreadIdentity(
  thread: CodexThread,
  sessionsDir = storeFor("codex").sessionsRoot() ?? "",
): CodexThreadIdentity | null {
  const threadPath = typeof thread.path === "string" ? thread.path : ""
  if (!thread.id || !threadPath || !isAbsolute(threadPath)) return null

  const root = resolve(sessionsDir)
  const filePath = resolve(threadPath)
  const fileName = uncompressedTranscriptName(relative(root, filePath))
  if (
    !fileName
    || fileName === ".."
    || fileName.startsWith(`..${sep}`)
    || isAbsolute(fileName)
    || !fileName.endsWith(".jsonl")
  ) {
    return null
  }

  return {
    sessionId: thread.id,
    fileName: fileName.split(sep).join("/"),
    filePath,
  }
}

export function isCodexAppServerUnavailable(error: unknown): boolean {
  if (error instanceof CodexCompatibilityUnavailableError) return true
  if (error instanceof CodexAppServerRpcError) return error.code === -32601
  if (typeof error !== "object" || error === null) return false
  const code = "code" in error ? String(error.code) : ""
  return code === "ENOENT"
}
