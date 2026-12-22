// SHARED SESSION CORE: edit shared/session only; cogpit-memory copies are generated.
import { computeStats, createEmptySessionStats, mergeTokenUsage } from "./sessionStats"
import { appendAssistantText } from "./turnContent"
import { agentSignedOutTitle, classifyAgentFailure } from "./agentFailures"
import { awaitingAgentsStatus, type AgentLaunch } from "./backgroundAgents"
import { linkAsyncAnswers } from "./asyncAnswers"
import { cutsBeforeBoundaries } from "./pageCuts"
import { composerPromptText } from "./composerContext"
import {
  findFailedNestedPatchCallIds,
  parseCodexToolPatches,
} from "./codex-patches"
import {
  codexMessageToUser,
  isCodexQuestionTool,
  normalizeFunctionName,
  normalizePlanToTodos,
  normalizeQuestions,
  parseCustomToolOutput,
  type CodexToolOutput,
} from "./codex-tool-normalization"
import type {
  AgentFailure,
  AudioBlock,
  ContentBlock,
  ImageBlock,
  ParseSessionOptions,
  ParsedSession,
  RawRecord,
  SessionStatusInfo,
  SubAgentMessage,
  ThinkingBlock,
  TokenUsage,
  ToolCall,
  Turn,
} from "./types"

export {
  extractApplyPatchInputs,
  findFailedNestedPatchCallIds,
  parseApplyPatch,
  parseCodexToolPatches,
} from "./codex-patches"
export { parseCustomToolOutput } from "./codex-tool-normalization"

interface CodexRecord {
  timestamp?: string
  /** Position in the rollout, written by Codex 0.16x; `session_meta` is 0. */
  ordinal?: number
  /** On the `session_meta` a transcript page carries: the last ordinal in the whole rollout. */
  rolloutLastOrdinal?: number
  type?: string
  payload?: Record<string, unknown>
}

interface CodexMetadata {
  sessionId: string
  version: string
  gitBranch: string
  cwd: string
  model: string
  slug: string
  name: string
  branchedFrom?: { sessionId: string; turnIndex?: number | null }
  firstUserMessage: string
  lastUserMessage: string
  timestamp: string
  lastTimestamp: string
  turnCount: number
  /** True when this session is a Codex sub-agent (spawned by spawn_agent) */
  isSubagent: boolean
  /** Parent session ID for sub-agent sessions */
  parentSessionId: string | null
  /** Canonical collaboration path for the agent that owns this rollout. */
  agentPath: string
}

const SKIP_PROMPT_PREFIXES = [
  "# AGENTS.md instructions",
  "<recommended_plugins>",
  "<environment_context>",
  "<permissions instructions>",
  "<collaboration_mode>",
  "<skills_instructions>",
]

function safeParseLine(line: string): CodexRecord | null {
  try {
    return JSON.parse(line) as CodexRecord
  } catch {
    return null
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * The session a rollout was forked or spawned from, read from its
 * `session_meta` payload. Forks name it in `forked_from_id`; spawned threads
 * and reviews in `parent_thread_id`, and some spawned threads only under
 * `source.subagent.thread_spawn`.
 */
export function codexParentId(payload: Record<string, unknown>): string | null {
  const source = isObject(payload.source) ? payload.source : null
  const subagent = source && isObject(source.subagent) ? source.subagent : null
  const threadSpawn = subagent && isObject(subagent.thread_spawn) ? subagent.thread_spawn : null
  for (const candidate of [payload.forked_from_id, payload.parent_thread_id, threadSpawn?.parent_thread_id]) {
    if (typeof candidate === "string" && candidate) return candidate
  }
  return null
}

/**
 * A sub-agent rollout opens with a copy of its parent's history, which the
 * child's own `session_meta` bounds with `subagent_history_start_ordinal`.
 * Returns a test for those copied records, or null when nothing was copied.
 *
 * Rollouts Codex converted from older versions carry a boundary at the end of
 * the file, which would hide the child's own work along with the copy, so a
 * boundary counts only once the rollout runs past it. A page of the rollout
 * learns how far it runs from `rolloutLastOrdinal` (see `codexPageHeaderLine`).
 */
function inheritedHistoryFilter(records: readonly CodexRecord[]): ((record: CodexRecord) => boolean) | null {
  const meta = records.find((record) => record?.type === "session_meta")
  const start = historyStart(meta)
  if (start === null) return null
  if (!reachesPast(meta?.rolloutLastOrdinal, start) && !records.some((record) => reachesPast(record?.ordinal, start))) return null
  return copiedBefore(start)
}

/** The ordinal a sub-agent's own history starts at, from its `session_meta`. */
function historyStart(meta: CodexRecord | null | undefined): number | null {
  const start = meta?.payload?.subagent_history_start_ordinal
  return typeof start === "number" ? start : null
}

function reachesPast(ordinal: unknown, start: number): boolean {
  return typeof ordinal === "number" && ordinal >= start
}

function copiedBefore(start: number): (record: CodexRecord) => boolean {
  return (record) => typeof record.ordinal === "number" && record.ordinal > 0 && record.ordinal < start
}

/**
 * A rollout's first line as a page of it carries it: a sub-agent's
 * `session_meta` gains the ordinal of the rollout's last record, so a page
 * holding only copied history still knows its history boundary is real.
 */
export async function codexPageHeaderLine(
  firstLine: string,
  lastLines: () => Promise<readonly string[]>,
): Promise<string> {
  if (!firstLine.includes('"subagent_history_start_ordinal"')) return firstLine
  const meta = safeParseLine(firstLine)
  if (meta?.type !== "session_meta") return firstLine
  const lines = await lastLines()
  for (let index = lines.length - 1; index >= 0; index--) {
    const ordinal = safeParseLine(lines[index])?.ordinal
    if (typeof ordinal === "number") return JSON.stringify({ ...meta, rolloutLastOrdinal: ordinal })
  }
  return firstLine
}

interface SubAgentActivity {
  agentId: string
  agentPath: string
  kind: string
  eventId: string
  model: string | null
  effort: string | null
}

function subAgentActivitySource(record: CodexRecord): Record<string, unknown> | null {
  const payload = record.payload
  if (record.type !== "event_msg" || !isObject(payload)) return null
  if (payload.type === "sub_agent_activity") return payload
  if (payload.type === "item_completed" && isObject(payload.item) && payload.item.type === "SubAgentActivity") return payload.item
  return null
}

/**
 * A sub-agent lifecycle event, from either the `sub_agent_activity` event or
 * the `SubAgentActivity` item later CLIs complete in its place.
 */
function readSubAgentActivity(record: CodexRecord): SubAgentActivity | null {
  const source = subAgentActivitySource(record)
  if (!source || typeof source.agent_thread_id !== "string" || typeof source.agent_path !== "string") return null
  return {
    agentId: source.agent_thread_id,
    agentPath: source.agent_path,
    kind: typeof source.kind === "string" ? source.kind : "started",
    eventId: findString(source.event_id, source.id) ?? "",
    model: findString(source.model) || null,
    effort: findString(source.reasoning_effort) || null,
  }
}

/**
 * HTTP status inside Codex's error info, which the rollout spells in snake case
 * and the app server in camel case, under variant names that change between
 * releases.
 */
function httpStatusIn(info: unknown, depth = 0): number | undefined {
  if (info === "unauthorized") return 401
  if (!isObject(info) || depth > 3) return undefined
  const status = info.http_status_code ?? info.httpStatusCode
  if (typeof status === "number") return status
  for (const nested of Object.values(info)) {
    const found = httpStatusIn(nested, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * The provider's own sentence when Codex passes its error body through as the
 * message, which CLIs before 0.165 do for a model they cannot find.
 */
function providerErrorMessage(message: string): string {
  try {
    const body: unknown = JSON.parse(message)
    if (isObject(body) && isObject(body.error) && typeof body.error.message === "string" && body.error.message.trim()) return body.error.message.trim()
  } catch {
    // Not a JSON body: the message is already the sentence.
  }
  return message
}

/**
 * A model Codex accepted but the provider would not serve. Codex 0.165+ says
 * so in its error info; earlier CLIs report `other` with the provider's body.
 */
function isModelNotFound(info: unknown, message: string): boolean {
  return info === "modelNotFound" || info === "model_not_found" || /"code"\s*:\s*"model_not_found"/.test(message)
}

/** Why a Codex turn failed, from a rollout `task_complete.error` or an app-server `TurnError`. */
export function codexErrorFailure(error: unknown): AgentFailure | null {
  if (!isObject(error) || typeof error.message !== "string" || !error.message.trim()) return null
  const info = error.codex_error_info ?? error.codexErrorInfo
  if (isModelNotFound(info, error.message)) return { reason: "model_unavailable", message: providerErrorMessage(error.message.trim()) }
  const details = [error.additional_details, error.additionalDetails].find((value) => typeof value === "string" && value.trim())
  const status = httpStatusIn(info)
  const failure = classifyAgentFailure(error.message.trim(), status)
  return failure.reason === "other" && typeof details === "string"
    ? { ...classifyAgentFailure(details, status), message: error.message.trim() }
    : failure
}

/** Why a turn failed, when its `task_complete` says it did (Codex 0.160.1+). */
function turnFailure(payload: Record<string, unknown>): AgentFailure | null {
  return payload.type === "task_complete" ? codexErrorFailure(payload.error) : null
}

function isCodexRecord(record: CodexRecord | null): record is CodexRecord {
  if (!record || typeof record.type !== "string") return false
  return record.type === "session_meta"
    || record.type === "turn_context"
    || record.type === "event_msg"
    || record.type === "response_item"
    || record.type === "inter_agent_communication_metadata"
    || record.type === "compacted"
    || record.type === "world_state"
}

function extractMessageText(payload: Record<string, unknown> | undefined, blockType: "input_text" | "output_text"): string {
  const content = payload?.content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block): block is Record<string, unknown> => isObject(block) && block.type === blockType && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim()
}

const CODEX_IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/is
const CODEX_AUDIO_DATA_URL = /^data:(audio\/(?:wav|x-wav|mpeg|mp4|webm|ogg));base64,(.+)$/is

function parseImageDataUrl(value: unknown): ImageBlock | null {
  if (typeof value !== "string") return null
  const match = CODEX_IMAGE_DATA_URL.exec(value)
  if (!match?.[1] || !match[2]) return null
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: match[1].toLowerCase(),
      data: match[2],
    },
  }
}

function parseAudioDataUrl(value: unknown): AudioBlock | null {
  if (typeof value !== "string") return null
  const match = CODEX_AUDIO_DATA_URL.exec(value)
  if (!match?.[1] || !match[2]) return null
  return {
    type: "audio",
    source: {
      type: "base64",
      media_type: match[1].toLowerCase(),
      data: match[2],
    },
  }
}

function extractEventMessageImages(payload: Record<string, unknown>): ImageBlock[] {
  if (!Array.isArray(payload.images)) return []
  return payload.images
    .map(parseImageDataUrl)
    .filter((image): image is ImageBlock => image !== null)
}

function extractEventMessageAudio(payload: Record<string, unknown>): AudioBlock[] {
  if (!Array.isArray(payload.audio)) return []
  return payload.audio
    .map(parseAudioDataUrl)
    .filter((audio): audio is AudioBlock => audio !== null)
}

function extractResponseMessageImages(payload: Record<string, unknown>): ImageBlock[] {
  if (!Array.isArray(payload.content)) return []
  return payload.content
    .filter((block): block is Record<string, unknown> => (
      isObject(block) && block.type === "input_image"
    ))
    .map((block) => parseImageDataUrl(block.image_url))
    .filter((image): image is ImageBlock => image !== null)
}

function extractResponseMessageAudio(payload: Record<string, unknown>): AudioBlock[] {
  if (!Array.isArray(payload.content)) return []
  return payload.content
    .filter((block): block is Record<string, unknown> => (
      isObject(block) && block.type === "input_audio"
    ))
    .map((block) => parseAudioDataUrl(block.audio_url))
    .filter((audio): audio is AudioBlock => audio !== null)
}

function buildCodexUserContent(
  message: string,
  images: ImageBlock[],
  audio: AudioBlock[] = [],
  localImages: string[] = [],
  localAudio: string[] = [],
): string | ContentBlock[] {
  const attachmentSuffix = [
    ...localImages.map((path) => `\n![image](<${path}>)`),
    ...localAudio.map((path) => `\n[audio attachment](<${path}>)`),
  ].join("")
  const text = message + attachmentSuffix
  if (images.length === 0 && audio.length === 0) return text
  return [
    ...images,
    ...audio,
    ...(text ? [{ type: "text" as const, text }] : []),
  ]
}

interface InterAgentMessage {
  messageType: string | null
  text: string
}

function extractInterAgentMessage(payload: Record<string, unknown>): InterAgentMessage {
  const rawText = extractMessageText(payload, "input_text")
  if (!rawText) return { messageType: null, text: "" }

  // Multi-agent messages use a small plaintext routing envelope. Only the
  // payload belongs in the transcript; routing metadata is already represented
  // by author/recipient fields on the response item.
  const headerEnd = rawText.match(/\r?\nPayload:\s*(?:\r?\n|$)/)
  if (!rawText.startsWith("Message Type:") || !headerEnd || headerEnd.index === undefined) {
    return { messageType: null, text: rawText.trim() }
  }

  const header = rawText.slice(0, headerEnd.index)
  const messageType = header.match(/^Message Type:\s*([^\r\n]+)/)?.[1]?.trim().toUpperCase() ?? null
  const text = rawText.slice(headerEnd.index + headerEnd[0].length).trim()
  return { messageType, text }
}

function agentNameFromPath(agentPath: string): string | null {
  const segments = agentPath.split(/[\\/]/).filter(Boolean)
  return segments.at(-1) ?? null
}

function readableAgentPrompt(value: unknown): string {
  if (typeof value !== "string") return ""
  const prompt = value.trim()
  // Codex 0.144 encrypts delegated task payloads in persisted rollouts. Do not
  // surface that ciphertext as if it were the human-readable agent prompt.
  if (/^gAAAAA[A-Za-z0-9_-]+$/.test(prompt)) return ""
  return prompt
}

function normalizePromptText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  if (SKIP_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return ""
  return trimmed
}

function parseTokenUsage(value: unknown): TokenUsage | null {
  if (!isObject(value)) return null
  const reportedInputTokens = typeof value.input_tokens === "number" ? value.input_tokens : 0
  const outputTokens = typeof value.output_tokens === "number" ? value.output_tokens : 0
  const cacheCreation = typeof value.cache_write_input_tokens === "number"
    ? value.cache_write_input_tokens
    : typeof value.cache_creation_input_tokens === "number" ? value.cache_creation_input_tokens : 0
  const nativeCachedInput = typeof value.cached_input_tokens === "number"
    ? Math.max(0, value.cached_input_tokens)
    : null
  const cacheRead = nativeCachedInput
    ?? (typeof value.cache_read_input_tokens === "number" ? value.cache_read_input_tokens : 0)
  // Codex reports input_tokens inclusive of cached input. TokenUsage follows
  // the Anthropic-shaped split used by the rest of Cogpit, where input_tokens
  // is uncached and cache_read_input_tokens is tracked separately.
  const inputTokens = nativeCachedInput === null
    ? reportedInputTokens
    : Math.max(0, reportedInputTokens - nativeCachedInput)
  if (inputTokens === 0 && outputTokens === 0 && cacheCreation === 0 && cacheRead === 0) return null
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead,
  }
}

function appendThinking(turn: Turn, text: string, timestamp: string): void {
  if (!text) return
  const block: ThinkingBlock = { type: "thinking", thinking: text, signature: "" }
  turn.thinking.push(block)
  const last = turn.contentBlocks[turn.contentBlocks.length - 1]
  if (last && last.kind === "thinking") {
    last.blocks.push(block)
    return
  }
  turn.contentBlocks.push({ kind: "thinking", blocks: [block], timestamp })
}

function appendToolCall(turn: Turn, toolCall: ToolCall, timestamp: string): void {
  turn.toolCalls.push(toolCall)
  const last = turn.contentBlocks[turn.contentBlocks.length - 1]
  if (last && last.kind === "tool_calls" && last.timestamp === timestamp) {
    last.toolCalls.push(toolCall)
    return
  }
  turn.contentBlocks.push({ kind: "tool_calls", toolCalls: [toolCall], timestamp })
}

function finalizeTurn(turns: Turn[], current: Turn | null, lastTimestamp: string): Turn | null {
  if (!current) return null
  const hasContent = current.userMessage !== null
    || current.assistantText.length > 0
    || current.toolCalls.length > 0
    || current.thinking.length > 0
    || current.subAgentActivity.length > 0
  if (!hasContent) return null

  if (current.timestamp && lastTimestamp) {
    const start = new Date(current.timestamp).getTime()
    const end = new Date(lastTimestamp).getTime()
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      current.durationMs = end - start
    }
  }

  turns.push(current)
  return null
}

function parseToolInput(argumentsText: unknown): Record<string, unknown> {
  if (typeof argumentsText !== "string" || !argumentsText.trim()) return {}
  try {
    const parsed = JSON.parse(argumentsText)
    return isObject(parsed) ? parsed : { value: parsed }
  } catch {
    return { raw: argumentsText }
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value ?? "")
  }
}

function findString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string")
}

/** Code mode nests operations inside an `exec` script, which renders them itself. */
function isCodeModeChild(callId: string): boolean {
  return callId.startsWith("exec-")
}

function parseMcpEventResult(value: unknown): CodexToolOutput {
  if (!isObject(value)) return { text: safeStringify(value), isError: false }
  if ("Err" in value) return { text: safeStringify(value.Err), isError: true }
  const ok = isObject(value.Ok) ? value.Ok : null
  if (!ok) return { text: safeStringify(value), isError: false }

  const parsedContent = parseCustomToolOutput({ ...ok, content: ok.content })
  const text = parsedContent.text
    || (parsedContent.images?.length ? "" : ok.structuredContent !== undefined ? safeStringify(ok.structuredContent) : safeStringify(ok))
  return {
    ...parsedContent,
    text,
    isError: parsedContent.isError,
  }
}

/**
 * Codex reuses one `turn_id` across every `turn_context` record it writes for
 * a thread, so a post-compaction segment carries the same id as the segment
 * that preceded it. Qualifying the id with the turn's opening timestamp keeps
 * it unique per segment and stable across full and paged parses — timeline
 * paging deduplicates by turn id, and a collision there silently discards the
 * older page's turn along with its prompt.
 *
 * A turn Codex never labelled falls back to a random id, which is stable
 * within one parse but not across them.
 */
function createTurn(id: string, timestamp: string, model: string | null): Turn {
  return {
    id,
    userMessage: null,
    contentBlocks: [],
    thinking: [],
    assistantText: [],
    toolCalls: [],
    subAgentActivity: [],
    timestamp,
    durationMs: null,
    tokenUsage: null,
    model,
  }
}

/**
 * The prompt a record carries, or "" for any other record, including the
 * AGENTS.md, environment and other context Codex injects as user messages.
 */
export function codexPromptText(record: { type?: unknown; payload?: unknown }): string {
  const payload = isObject(record.payload) ? record.payload : null
  if (record.type === "event_msg" && payload?.type === "user_message" && typeof payload.message === "string") {
    return normalizePromptText(payload.message)
  }
  if (record.type === "response_item" && payload?.type === "message" && payload.role === "user") {
    return normalizePromptText(extractMessageText(payload, "input_text"))
  }
  return ""
}

/**
 * Reads each prompt in a rollout once, fed its records in order.
 *
 * Codex 0.15x+ writes a prompt only as a `response_item` user message. Older
 * CLIs follow that record with an `event_msg` `user_message` echo of it, which
 * this skips.
 */
export function createCodexPromptReader(): (record: { type?: unknown; payload?: unknown }) => string {
  let echoPending = false
  return (record) => {
    const payload = isObject(record.payload) ? record.payload : null
    if (record.type === "event_msg" && payload?.type === "user_message") {
      const isEcho = echoPending
      echoPending = false
      return isEcho ? "" : codexPromptText(record)
    }
    if (record.type !== "response_item") return ""
    const prompt = codexPromptText(record)
    if (prompt) echoPending = true
    else if (payload?.type !== "message" || payload.role !== "user") echoPending = false
    return prompt
  }
}

/**
 * Whether a record may open a turn when none is active.
 *
 * Session metadata and instruction records carry no turn content, but every
 * paged read prepends the file header, so letting them open a turn would stamp
 * each page's leading turn with the session-start timestamp and inflate its
 * duration. Records that only ever attach to an existing turn are unaffected:
 * this is consulted only when no turn is open.
 */
function recordOpensTurn(record: CodexRecord, payload: Record<string, unknown> | undefined): boolean {
  if (record.type === "session_meta") return false
  if (record.type === "event_msg" && payload?.type === "task_started") return false
  if (record.type === "response_item" && payload?.type === "message") {
    if (payload.role === "developer" || payload.role === "system") return false
    if (payload.role === "user") {
      return codexPromptText(record) !== ""
        || extractResponseMessageImages(payload).length > 0
        || extractResponseMessageAudio(payload).length > 0
    }
  }
  return true
}

interface CodexMetadataReader {
  add(record: CodexRecord): void
  result(): CodexMetadata
}

/** Folds a rollout's records into its metadata one at a time, skipping those `isInherited` names. */
function codexMetadataReader(isInherited: ((record: CodexRecord) => boolean) | null): CodexMetadataReader {
  let sessionId = ""
  let version = ""
  let gitBranch = ""
  let cwd = ""
  let model = ""
  let branchedFrom: { sessionId: string; turnIndex?: number | null } | undefined
  let firstUserMessage = ""
  let lastUserMessage = ""
  let timestamp = ""
  let lastTimestamp = ""
  let turnCount = 0
  let isSubagent = false
  let parentSessionId: string | null = null
  let agentPath = "/root"

  const readPrompt = createCodexPromptReader()

  function add(record: CodexRecord): void {
    if (!isObject(record.payload) || isInherited?.(record)) return
    if (record.type === "session_meta") {
      sessionId ||= typeof record.payload.id === "string" ? record.payload.id : ""
      version ||= typeof record.payload.cli_version === "string" ? record.payload.cli_version : ""
      cwd ||= typeof record.payload.cwd === "string" ? record.payload.cwd : ""
      if (!branchedFrom && isObject(record.payload.branchedFrom)) {
        const sourceId = typeof record.payload.branchedFrom.sessionId === "string"
          ? record.payload.branchedFrom.sessionId
          : ""
        if (sourceId) {
          branchedFrom = {
            sessionId: sourceId,
            turnIndex: typeof record.payload.branchedFrom.turnIndex === "number"
              ? record.payload.branchedFrom.turnIndex
              : null,
          }
        }
      }
      // Detect sub-agent sessions via source.subagent
      const source = isObject(record.payload.source) ? record.payload.source : null
      if (source && isObject(source.subagent)) {
        isSubagent = true
        const threadSpawn = isObject(source.subagent.thread_spawn) ? source.subagent.thread_spawn : null
        if (threadSpawn && typeof threadSpawn.agent_path === "string") {
          agentPath = threadSpawn.agent_path
        }
      }
      parentSessionId = codexParentId(record.payload) ?? parentSessionId
      const git = isObject(record.payload.git) ? record.payload.git : null
      gitBranch ||= git && typeof git.branch === "string" ? git.branch : ""
    }
    if (record.type === "turn_context") {
      model ||= typeof record.payload.model === "string" ? record.payload.model : ""
      cwd ||= typeof record.payload.cwd === "string" ? record.payload.cwd : ""
    }

    const prompt = composerPromptText(readPrompt(record))
    if (!prompt) return

    if (!firstUserMessage) firstUserMessage = prompt
    lastUserMessage = prompt
    turnCount++
    if (!timestamp) timestamp = record.timestamp ?? ""
    lastTimestamp = record.timestamp ?? lastTimestamp
  }

  return {
    add,
    result: () => ({
      sessionId,
      version,
      gitBranch,
      cwd,
      model,
      slug: "",
      name: "",
      branchedFrom,
      firstUserMessage,
      lastUserMessage,
      timestamp,
      lastTimestamp: lastTimestamp || timestamp,
      turnCount,
      isSubagent,
      parentSessionId,
      agentPath,
    }),
  }
}

function extractMetadataFromRecords(records: CodexRecord[]): CodexMetadata {
  const reader = codexMetadataReader(inheritedHistoryFilter(records))
  for (const record of records) reader.add(record)
  return reader.result()
}

export function isCodexSessionText(jsonlText: string): boolean {
  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    return isCodexRecord(safeParseLine(trimmed))
  }
  return false
}

const ITEM_COMPLETED = '"type":"event_msg","payload":{"type":"item_completed",'
const ITEM_TYPE = '"item":{"type":"'
/** How far into a line its payload's item type is looked for; Codex writes it near character 200. */
const ITEM_TYPE_WINDOW = 512

/**
 * True for the `item_completed` events Codex writes beside the records that
 * carry the same items, other than `SubAgentActivity`, which the parser reads. They are 40 to 70% of a rollout's bytes, and a generated image's
 * base64 rides in one a second time.
 *
 * Quotes inside a JSON string are escaped, so the event and item keys only
 * match as keys. A `{` before either, other than the line's own and the
 * payload's, would mean a nested object, and the line is kept.
 */
export function isCodexNoiseLine(line: string): boolean {
  const head = line.slice(0, ITEM_TYPE_WINDOW)
  const at = head.indexOf(ITEM_COMPLETED)
  if (at <= 0 || head.lastIndexOf("{", at) !== 0) return false
  const payload = at + ITEM_COMPLETED.indexOf("{")
  const item = head.indexOf(ITEM_TYPE, payload)
  if (item < 0 || head.indexOf("{", payload + 1) !== item + ITEM_TYPE.indexOf("{")) return false
  return !head.startsWith('SubAgentActivity"', item + ITEM_TYPE.length)
}

/** True when already-parsed raw records came from this CLI. */
export function isCodexRawRecords(records: readonly { type?: unknown }[]): boolean {
  return isCodexRecord((records[0] ?? null) as CodexRecord | null)
}

export function extractCodexMetadataFromLines(lines: string[]) {
  const records = lines.map(safeParseLine).filter(isCodexRecord)
  return extractMetadataFromRecords(records)
}

/**
 * `extractCodexMetadataFromLines` for a rollout read a line at a time, so no
 * reader holds it whole. History a sub-agent copied from its parent is told
 * apart from its header onward, so `readLines` is called a second time only
 * when the header comes after other records and the rollout runs past its
 * history boundary.
 */
export async function extractCodexMetadataFromLineStream(
  readLines: () => AsyncIterable<string> | Iterable<string>,
): Promise<CodexMetadata> {
  const whole = codexMetadataReader(null)
  let own: CodexMetadataReader | null = null
  let meta: CodexRecord | null = null
  let sawRecord = false
  let highestOrdinal = -Infinity
  for await (const line of readLines()) {
    const record = safeParseLine(line)
    if (!isCodexRecord(record)) continue
    if (!meta && record.type === "session_meta") {
      meta = record
      const start = historyStart(meta)
      if (start !== null && !sawRecord) own = codexMetadataReader(copiedBefore(start))
    }
    sawRecord = true
    if (typeof record.ordinal === "number") highestOrdinal = Math.max(highestOrdinal, record.ordinal)
    whole.add(record)
    own?.add(record)
  }

  const start = historyStart(meta)
  if (start === null || (!reachesPast(meta?.rolloutLastOrdinal, start) && highestOrdinal < start)) return whole.result()
  if (own) return own.result()
  const again = codexMetadataReader(copiedBefore(start))
  for await (const line of readLines()) {
    const record = safeParseLine(line)
    if (isCodexRecord(record)) again.add(record)
  }
  return again.result()
}

interface CodexWalk extends ParsedSession {
  /**
   * Index, into the array handed to the walk, at which each turn began — the
   * `turn_context` that configures a turn when there is one, otherwise the
   * record that opened it.
   */
  turnStartIndices: number[]
}

/**
 * The single Codex turn walk: builds the turns *and* reports where each one
 * started.
 *
 * Turn boundaries used to be a second predicate that re-answered "what starts a
 * turn" independently, and it drifted — it only recognised the `event_msg`
 * prompt shape, which current CLI versions no longer write, so every boundary
 * scan came back empty and undo silently kept nothing. Deriving both from one
 * pass makes that class of disagreement unrepresentable.
 *
 * Non-Codex entries are skipped in place rather than filtered out, so the
 * returned indexes stay aligned with the caller's array — `turnBoundaryLines`
 * substitutes an empty record for a malformed line precisely so a bad line
 * cannot shift the cut.
 */
function walkCodexRecords(
  records: readonly Record<string, unknown>[],
  options?: ParseSessionOptions,
): CodexWalk {
  const metadata = extractMetadataFromRecords(
    (records as readonly CodexRecord[]).filter(isCodexRecord),
  )
  const turns: Turn[] = []
  const pendingToolCalls = new Map<string, ToolCall>()
  const webSearchCalls = new Map<string, ToolCall>()
  // apply_patch parent callId → synthetic per-file tool calls
  const patchCallIds = new Map<string, { calls: ToolCall[]; direct: boolean }>()
  // spawn_agent call tracking
  const spawnAgentCalls = new Map<string, {
    callId: string
    message: string
    taskName: string | null
    model: string | null
    agentType: string | null
    timestamp: string
  }>()
  type AgentInfo = {
    agentId: string
    nickname: string | null
    agentPath: string | null
    message: string
    model: string | null
    effort?: string | null
    agentType: string | null
    timestamp: string
    parentToolCallId: string
  }
  // agentId → resolved agent info (from legacy spawn results or 0.144 activity events)
  const agentRegistry = new Map<string, AgentInfo>()
  const agentIdByPath = new Map<string, string>()
  const agentIdBySpawnCall = new Map<string, string>()
  // One mutable presentation object per agent. Content blocks retain a reference
  // to this object, so later activity/final-answer records update in place.
  const agentMessages = new Map<string, { message: SubAgentMessage; turn: Turn }>()

  function upsertAgentMessage(
    agentId: string,
    targetTurn: Turn,
    eventTimestamp: string,
    update: { status?: string; text?: string } = {},
  ): SubAgentMessage {
    const info = agentRegistry.get(agentId)
    let entry = agentMessages.get(agentId)

    if (!entry) {
      const agentMessage: SubAgentMessage = {
        agentId,
        parentToolUseId: info?.parentToolCallId || undefined,
        agentName: info?.nickname ?? (info?.agentPath ? agentNameFromPath(info.agentPath) : null),
        subagentType: info?.agentType ?? null,
        type: "assistant",
        content: null,
        toolCalls: [],
        thinking: [],
        text: [],
        timestamp: info?.timestamp ?? eventTimestamp,
        tokenUsage: null,
        model: info?.model ?? null,
        ...(info?.effort ? { effort: info.effort } : {}),
        isBackground: false,
        prompt: info?.message || undefined,
        status: update.status ?? "running",
      }
      targetTurn.subAgentActivity.push(agentMessage)
      const lastBlock = targetTurn.contentBlocks[targetTurn.contentBlocks.length - 1]
      if (lastBlock?.kind === "sub_agent") {
        lastBlock.messages.push(agentMessage)
      } else {
        targetTurn.contentBlocks.push({ kind: "sub_agent", messages: [agentMessage], timestamp: eventTimestamp })
      }
      entry = { message: agentMessage, turn: targetTurn }
      agentMessages.set(agentId, entry)
    }

    const agentMessage = entry.message
    if (info) {
      agentMessage.parentToolUseId = info.parentToolCallId || agentMessage.parentToolUseId
      agentMessage.agentName = info.nickname ?? (info.agentPath ? agentNameFromPath(info.agentPath) : agentMessage.agentName)
      agentMessage.subagentType = info.agentType
      agentMessage.model = info.model
      if (info.effort) agentMessage.effort = info.effort
      agentMessage.prompt = info.message || agentMessage.prompt
    }

    if (update.text && !agentMessage.text.includes(update.text)) {
      agentMessage.text.push(update.text)
      agentMessage.content = agentMessage.text.join("\n\n")
    }

    if (update.status) {
      const terminalStatuses = new Set(["completed", "failed", "interrupted"])
      if (!(update.status === "running" && agentMessage.status && terminalStatuses.has(agentMessage.status))) {
        agentMessage.status = update.status
      }
      if (terminalStatuses.has(update.status) && agentMessage.timestamp && eventTimestamp) {
        const startedAt = new Date(agentMessage.timestamp).getTime()
        const endedAt = new Date(eventTimestamp).getTime()
        if (Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt >= startedAt) {
          agentMessage.durationMs = endedAt - startedAt
        }
      }
    }

    return agentMessage
  }

  let current: Turn | null = null
  let currentTurnId: string | null = null
  // A prompt steered into the running turn. Older CLIs echo it as the next
  // `user_message` event, possibly decorated, so the echo is matched by position.
  let queuedPromptEcho = false
  let currentModel: string | null = metadata.model || null
  let lastTurnTimestamp = ""
  let pendingCompaction: string | null = null
  // False until this window has seen a record that starts a turn. Only the
  // first turn of a window can therefore be a fragment; every later one opens
  // after a `turn_context` or a user message.
  let sawTurnStart = false
  // Where the turn now being built began. A `turn_context` configures the turn
  // that follows it, so the boundary is the context record rather than the
  // prompt — cutting at the prompt would strand a context record belonging to a
  // turn that no longer exists.
  const turnStartIndices: number[] = []
  const usedTurnIds = new Set<string>()
  let recordIndex = 0
  let pendingContextIndex: number | null = null
  let pendingTurnStart: number | null = null

  /**
   * Finalize the open turn and, only if it actually became a turn, record where
   * it started. `finalizeTurn` drops a turn that never gathered content, so
   * committing the index on creation instead would leave a boundary pointing at
   * a turn the parser discarded.
   */
  function commitTurn(turn: Turn | null): Turn | null {
    const before = turns.length
    const result = finalizeTurn(turns, turn, lastTurnTimestamp)
    if (turns.length > before && pendingTurnStart !== null) {
      turnStartIndices.push(pendingTurnStart)
    }
    pendingTurnStart = null
    return result
  }

  /**
   * A turn's id is its CLI turn id and start time, or, for a turn the window
   * opened inside without one, its start time alone, so parsing the same
   * records again names it the same.
   */
  function createActiveTurn(turnId: string | null, timestamp: string, model: string | null): Turn {
    let id = turnId ? `${turnId}@${timestamp}` : `codex-turn@${timestamp}`
    for (let n = 2; usedTurnIds.has(id); n++) id = `${turnId ?? "codex-turn"}@${timestamp}#${n}`
    usedTurnIds.add(id)
    const turn = createTurn(id, timestamp, model)
    pendingTurnStart = pendingContextIndex ?? recordIndex
    pendingContextIndex = null
    if (!sawTurnStart) turn.isFragment = true
    if (pendingCompaction) {
      turn.compactionSummary = pendingCompaction
      pendingCompaction = null
    }
    return turn
  }

  function upsertWebSearchCall(
    targetTurn: Turn,
    id: string,
    input: Record<string, unknown>,
    status: string,
    timestamp: string,
  ) {
    const existing = webSearchCalls.get(id)
    if (existing) {
      existing.input = { ...existing.input, ...input }
      existing.result = status
      existing.isError = status === "failed"
      return
    }

    const toolCall: ToolCall = {
      id,
      name: "WebSearch",
      input,
      result: status,
      isError: status === "failed",
      timestamp,
    }
    webSearchCalls.set(id, toolCall)
    appendToolCall(targetTurn, toolCall, timestamp)
  }

  const isInherited = inheritedHistoryFilter(records as readonly CodexRecord[])

  for (let index = 0; index < records.length; index++) {
    const record = records[index] as CodexRecord
    if (!isCodexRecord(record) || isInherited?.(record)) continue
    recordIndex = index
    const payload = isObject(record.payload) ? record.payload : undefined
    const timestamp = record.timestamp ?? ""
    if (record.type !== "event_msg") queuedPromptEcho = false

    if (record.type === "compacted") {
      current = commitTurn(current)
      pendingCompaction = "Conversation compacted"
      lastTurnTimestamp = timestamp
      continue
    }

    // World-state snapshots are model context, not transcript turns.
    if (record.type === "world_state") continue

    if (record.type === "turn_context") {
      current = commitTurn(current)
      pendingContextIndex = index
      currentTurnId = typeof payload?.turn_id === "string" ? payload.turn_id : null
      currentModel = typeof payload?.model === "string" ? payload.model : currentModel
      lastTurnTimestamp = timestamp
      sawTurnStart = true
      continue
    }

    if (record.type === "event_msg" && payload?.type === "user_message" && typeof payload.message === "string") {
      if (queuedPromptEcho) {
        queuedPromptEcho = false
        continue
      }
      if (current && (current.assistantText.length > 0 || current.toolCalls.length > 0 || current.thinking.length > 0)) {
        current = commitTurn(current)
      }
      const opensWindow = !sawTurnStart
      sawTurnStart = true
      current ??= createActiveTurn(currentTurnId, timestamp, currentModel)
      if (opensWindow) current.opensOnPrompt = true
      const localImages = (Array.isArray(payload.local_images) ? payload.local_images : []).filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      )
      const localAudio = (Array.isArray(payload.local_audio) ? payload.local_audio : []).filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      )
      current.userMessage = buildCodexUserContent(
        payload.message,
        extractEventMessageImages(payload),
        extractEventMessageAudio(payload),
        localImages,
        localAudio,
      )
      current.isFragment = false
      current.timestamp = current.timestamp || timestamp
      lastTurnTimestamp = timestamp
      continue
    }

    if (!current && !recordOpensTurn(record, payload)) continue
    current ??= createActiveTurn(currentTurnId, timestamp, currentModel)
    if (!current.model && currentModel) current.model = currentModel
    if (!current.timestamp) current.timestamp = timestamp
    if (timestamp) lastTurnTimestamp = timestamp

    if (record.type === "event_msg" && payload?.type === "token_count") {
      const info = isObject(payload.info) ? payload.info : null
      const lastUsage = info ? parseTokenUsage(info.last_token_usage) : null
      if (lastUsage) {
        current.tokenUsage = mergeTokenUsage(current.tokenUsage, lastUsage)
      }
      continue
    }

    if (
      record.type === "event_msg"
      && payload?.type === "web_search_end"
      && typeof payload.call_id === "string"
    ) {
      const input: Record<string, unknown> = {}
      if (typeof payload.query === "string" && payload.query) input.query = payload.query
      if (isObject(payload.action)) input.action = payload.action
      upsertWebSearchCall(current, payload.call_id, input, "completed", timestamp)
      continue
    }

    if (
      record.type === "event_msg"
      && payload?.type === "mcp_tool_call_end"
      && typeof payload.call_id === "string"
      && isObject(payload.invocation)
    ) {
      const invocation = payload.invocation
      const server = typeof invocation.server === "string" ? invocation.server : "mcp"
      const tool = typeof invocation.tool === "string" ? invocation.tool : "tool"
      const input = isObject(invocation.arguments) ? invocation.arguments : {}
      const result = parseMcpEventResult(payload.result)
      const existing = pendingToolCalls.get(payload.call_id)
      if (existing) {
        existing.result = result.text
        existing.isError = result.isError
        if (result.images) existing.resultImages = result.images
        pendingToolCalls.delete(payload.call_id)
      } else if (!isCodeModeChild(payload.call_id)) {
        appendToolCall(current, {
          id: payload.call_id,
          name: `mcp__${server}__${tool}`,
          input,
          result: result.text,
          isError: result.isError,
          ...(result.images ? { resultImages: result.images } : {}),
          timestamp,
        }, timestamp)
      }
      continue
    }

    if (record.type === "event_msg" && payload) {
      const failure = turnFailure(payload)
      if (failure) {
        // A raw 401 with its request ids means nothing to someone who has never
        // signed in; the session's status carries the original for details.
        appendAssistantText(current, failure.reason === "not_signed_in" ? agentSignedOutTitle("codex") : failure.message, timestamp)
        continue
      }
    }

    const activity = readSubAgentActivity(record)
    if (activity) {
      const { agentId, agentPath, eventId, kind } = activity
      const spawnInfo = eventId ? spawnAgentCalls.get(eventId) : undefined
      const existingId = agentIdByPath.get(agentPath)
      const existing = agentRegistry.get(agentId) ?? (existingId ? agentRegistry.get(existingId) : undefined)

      // An `interacted` event may point back at the parent/root agent. Only a
      // `started` event (or a previously known agent) establishes a child.
      if (kind !== "started" && !existing && !spawnInfo) continue

      if (existingId && existingId !== agentId && !agentMessages.has(agentId)) {
        const provisionalEntry = agentMessages.get(existingId)
        if (provisionalEntry) {
          provisionalEntry.message.agentId = agentId
          agentMessages.delete(existingId)
          agentMessages.set(agentId, provisionalEntry)
        }
        agentRegistry.delete(existingId)
      }

      const info: AgentInfo = {
        agentId,
        nickname: existing?.nickname ?? agentNameFromPath(agentPath) ?? spawnInfo?.taskName ?? null,
        agentPath,
        message: existing?.message ?? spawnInfo?.message ?? "",
        model: activity.model ?? existing?.model ?? spawnInfo?.model ?? null,
        effort: activity.effort ?? existing?.effort ?? null,
        agentType: existing?.agentType ?? spawnInfo?.agentType ?? null,
        timestamp: existing?.timestamp ?? (timestamp || spawnInfo?.timestamp || ""),
        parentToolCallId: existing?.parentToolCallId ?? eventId,
      }
      agentRegistry.set(agentId, info)
      agentIdByPath.set(agentPath, agentId)
      if (eventId && (kind === "started" || spawnInfo)) agentIdBySpawnCall.set(eventId, agentId)

      const status = kind === "interrupted" || kind === "completed" ? kind : "running"
      upsertAgentMessage(agentId, current, timestamp, { status })
      continue
    }

    if (record.type !== "response_item" || !payload) continue

    if (payload.type === "reasoning") {
      const summary = Array.isArray(payload.summary)
        ? payload.summary.filter((item): item is string => typeof item === "string").join("\n")
        : ""
      appendThinking(current, summary.trim(), timestamp)
      continue
    }

    if (payload.type === "message" && payload.role === "assistant") {
      appendAssistantText(current, extractMessageText(payload, "output_text"), timestamp)
      continue
    }

    if (payload.type === "message" && payload.role === "user") {
      const text = normalizePromptText(extractMessageText(payload, "input_text"))
      // Sent while the turn was running: Codex steers it into the same turn. A
      // window that opens mid-turn has no prompt yet but already has content.
      if (current.userMessage !== null || current.contentBlocks.length > 0) {
        if (text) {
          current.contentBlocks.push({ kind: "queued_prompt", content: text, timestamp })
          queuedPromptEcho = true
        }
        continue
      }
      const images = extractResponseMessageImages(payload)
      const audio = extractResponseMessageAudio(payload)
      if (text || images.length > 0 || audio.length > 0) {
        current.userMessage = buildCodexUserContent(text, images, audio)
        current.isFragment = false
        sawTurnStart = true
      }
      continue
    }

    if (payload.type === "web_search_call" && typeof payload.id === "string") {
      const input: Record<string, unknown> = {}
      if (isObject(payload.action)) input.action = payload.action
      const status = typeof payload.status === "string" ? payload.status : "completed"
      upsertWebSearchCall(current, payload.id, input, status, timestamp)
      continue
    }

    if (payload.type === "tool_search_call") {
      const callId = findString(payload.call_id, payload.id) ?? ""
      if (callId) {
        const toolCall: ToolCall = {
          id: callId,
          name: "ToolSearch",
          input: isObject(payload.arguments) ? payload.arguments : {},
          result: null,
          isError: false,
          timestamp,
        }
        pendingToolCalls.set(callId, toolCall)
        appendToolCall(current, toolCall, timestamp)
      }
      continue
    }

    if (payload.type === "tool_search_output" && typeof payload.call_id === "string") {
      const toolCall = pendingToolCalls.get(payload.call_id)
      if (toolCall) {
        const tools = Array.isArray(payload.tools) ? payload.tools : []
        const names = tools
          .filter(isObject)
          .map((tool) => findString(tool.name) ?? "")
          .filter(Boolean)
        const count = names.length > 0 ? names.length : tools.length
        const found = `Found ${count} tool${count === 1 ? "" : "s"}`
        toolCall.result = names.length > 0 ? `${found}: ${names.join(", ")}` : found
        toolCall.isError = payload.status === "failed"
        pendingToolCalls.delete(payload.call_id)
      }
      continue
    }

    if (payload.type === "agent_message" && typeof payload.author === "string") {
      const author = payload.author
      const recipient = typeof payload.recipient === "string" ? payload.recipient : null
      const interAgentMessage = extractInterAgentMessage(payload)
      if (interAgentMessage.messageType === "NEW_TASK") continue

      const knownAgentId = agentIdByPath.get(author)
      // Outbound root → child routing messages are persisted too. They are not
      // sub-agent output and must not create a synthetic parent agent. A reply
      // without its preceding activity record is still recoverable when its
      // author is a descendant of, and recipient is, this rollout's agent.
      const isPotentialChild = author.startsWith(`${metadata.agentPath}/`)
        && (recipient === null || recipient === metadata.agentPath)
      if (!knownAgentId && !isPotentialChild) continue

      const agentId = knownAgentId ?? author
      if (!knownAgentId) {
        agentRegistry.set(agentId, {
          agentId,
          nickname: agentNameFromPath(author),
          agentPath: author,
          message: "",
          model: null,
          agentType: null,
          timestamp,
          parentToolCallId: "",
        })
        agentIdByPath.set(author, agentId)
      }

      let status: string | undefined
      if (interAgentMessage.messageType === "FINAL_ANSWER") status = "completed"
      else if (interAgentMessage.messageType === "ERROR" || interAgentMessage.messageType === "FAILED") status = "failed"
      else if (interAgentMessage.messageType === "INTERRUPTED") status = "interrupted"
      else if (interAgentMessage.messageType === "MESSAGE") status = "running"

      upsertAgentMessage(agentId, current, timestamp, {
        status,
        text: interAgentMessage.text || undefined,
      })
      continue
    }

    if (payload.type === "function_call" && typeof payload.call_id === "string") {
      const rawName = typeof payload.name === "string" ? payload.name : "tool"
      const functionName = normalizeFunctionName(rawName)
      const parsedInput = parseToolInput(payload.arguments)

      const message = codexMessageToUser(functionName, parsedInput)
      if (message !== null) {
        appendAssistantText(current, message, timestamp)
        continue
      }

      // Normalize Codex tool names + inputs to Claude Code equivalents
      let name = functionName
      let input = parsedInput
      if (functionName === "exec_command") {
        name = "Bash"
      } else if (functionName === "update_plan") {
        name = "TodoWrite"
        input = normalizePlanToTodos(parsedInput)
      } else if (isCodexQuestionTool(functionName)) {
        name = "AskUserQuestion"
        input = normalizeQuestions(parsedInput)
      }

      // Detect spawn_agent → synthesize sub-agent activity
      if (functionName === "spawn_agent") {
        spawnAgentCalls.set(payload.call_id as string, {
          callId: payload.call_id as string,
          message: readableAgentPrompt(parsedInput.message),
          taskName: typeof parsedInput.task_name === "string" ? parsedInput.task_name : null,
          model: typeof parsedInput.model === "string" ? parsedInput.model : null,
          agentType: typeof parsedInput.agent_type === "string" ? parsedInput.agent_type : null,
          timestamp,
        })
      }

      const toolCall: ToolCall = {
        id: payload.call_id,
        name,
        input,
        result: null,
        isError: false,
        timestamp,
        ...(functionName === "request_user_input_async" ? { asyncQuestion: true } : {}),
      }
      pendingToolCalls.set(toolCall.id, toolCall)
      appendToolCall(current, toolCall, timestamp)
      continue
    }

    if (payload.type === "function_call_output" && typeof payload.call_id === "string") {
      const toolCall = pendingToolCalls.get(payload.call_id)
      if (!toolCall) continue
      const parsedOutput = parseCustomToolOutput(payload.output)
      const output = parsedOutput.text
      toolCall.result = output
      toolCall.isError = parsedOutput.isError
      if (parsedOutput.images) toolCall.resultImages = parsedOutput.images
      pendingToolCalls.delete(payload.call_id)

      // Resolve spawn_agent result → create sub-agent entry
      if (toolCall.name === "spawn_agent" && output) {
        try {
          const result = JSON.parse(output) as Record<string, unknown>
          const agentId = typeof result.agent_id === "string"
            ? result.agent_id
            : agentIdBySpawnCall.get(toolCall.id) ?? ""
          const agentPath = typeof result.task_name === "string" ? result.task_name : null
          const nickname = typeof result.nickname === "string"
            ? result.nickname
            : agentPath ? agentNameFromPath(agentPath) : null
          if (agentId) {
            const spawnInfo = spawnAgentCalls.get(toolCall.id)
            const existing = agentRegistry.get(agentId)
            const info: AgentInfo = {
              agentId,
              nickname: nickname ?? existing?.nickname ?? spawnInfo?.taskName ?? null,
              agentPath: agentPath ?? existing?.agentPath ?? null,
              message: existing?.message ?? spawnInfo?.message ?? "",
              model: existing?.model ?? spawnInfo?.model ?? null,
              effort: existing?.effort ?? null,
              agentType: existing?.agentType ?? spawnInfo?.agentType ?? null,
              timestamp: existing?.timestamp ?? spawnInfo?.timestamp ?? timestamp,
              parentToolCallId: existing?.parentToolCallId ?? toolCall.id,
            }
            agentRegistry.set(agentId, info)
            agentIdBySpawnCall.set(toolCall.id, agentId)
            if (info.agentPath) agentIdByPath.set(info.agentPath, agentId)
            upsertAgentMessage(agentId, current, timestamp, { status: "running" })
          }
        } catch { /* skip */ }
      }

      // Resolve wait_agent result → attach sub-agent messages to turn
      if (toolCall.name === "wait_agent" && output && current) {
        try {
          const result = JSON.parse(output) as Record<string, unknown>
          const statusMap = isObject(result.status) ? result.status : {}
          for (const [agentId, status] of Object.entries(statusMap)) {
            const statusValue = isObject(status) ? status : {}
            const completedText = typeof statusValue.completed === "string" ? statusValue.completed : ""
            const failedText = typeof statusValue.failed === "string"
              ? statusValue.failed
              : typeof statusValue.error === "string" ? statusValue.error : ""
            const interruptedText = typeof statusValue.interrupted === "string" ? statusValue.interrupted : ""
            const lifecycle = completedText
              ? "completed"
              : failedText ? "failed"
                : interruptedText ? "interrupted"
                  : typeof statusValue.status === "string" ? statusValue.status : "running"
            if (!agentRegistry.has(agentId)) {
              agentRegistry.set(agentId, {
                agentId,
                nickname: null,
                agentPath: null,
                message: "",
                model: null,
                agentType: null,
                timestamp,
                parentToolCallId: "",
              })
            }
            upsertAgentMessage(agentId, current, timestamp, {
              status: lifecycle,
              text: completedText || failedText || interruptedText || undefined,
            })
          }
        } catch { /* skip */ }
      }

      continue
    }

    // Handle custom_tool_call (direct apply_patch, exec wrappers, exec_command)
    if (payload.type === "custom_tool_call" && typeof payload.call_id === "string") {
      const name = normalizeFunctionName(typeof payload.name === "string" ? payload.name : "tool")
      const rawInput = typeof payload.input === "string" ? payload.input : ""
      const callId = payload.call_id as string
      const perFileCalls = rawInput
        ? parseCodexToolPatches(name, rawInput, callId, timestamp, metadata.cwd)
        : []

      // Keep the modern exec wrapper visible because it may contain commands or
      // other nested tools in addition to apply_patch. Direct apply_patch keeps
      // its legacy presentation as file calls only.
      if (name !== "apply_patch") {
        const toolCall: ToolCall = {
          id: callId,
          name: name === "exec_command" ? "Bash" : name,
          input: parseToolInput(rawInput),
          result: null,
          isError: false,
          timestamp,
        }
        pendingToolCalls.set(toolCall.id, toolCall)
        appendToolCall(current, toolCall, timestamp)
      }

      for (const tc of perFileCalls) {
        pendingToolCalls.set(tc.id, tc)
        appendToolCall(current, tc, timestamp)
      }
      if (perFileCalls.length > 0) {
        patchCallIds.set(callId, {
          calls: perFileCalls,
          direct: name === "apply_patch",
        })
      }
      continue
    }

    if (payload.type === "custom_tool_call_output" && typeof payload.call_id === "string") {
      const callId = payload.call_id as string
      const { text, isError, images } = parseCustomToolOutput(payload.output)

      // Check if this is an apply_patch result (maps to multiple per-file calls)
      const patchCalls = patchCallIds.get(callId)
      if (patchCalls) {
        const failedIds = patchCalls.direct && isError
          ? new Set(patchCalls.calls.map((call) => call.id))
          : findFailedNestedPatchCallIds(text, isError, patchCalls.calls)
        for (const patchCall of patchCalls.calls) {
          const tc = pendingToolCalls.get(patchCall.id)
          if (tc) {
            tc.result = text
            tc.isError = failedIds.has(tc.id)
            pendingToolCalls.delete(tc.id)
          }
        }
        patchCallIds.delete(callId)
      }

      const toolCall = pendingToolCalls.get(callId)
      if (toolCall) {
        toolCall.result = text
        toolCall.isError = isError
        if (images) toolCall.resultImages = images
        pendingToolCalls.delete(callId)
      }
      continue
    }
  }

  commitTurn(current)
  const linkedTurns = linkAsyncAnswers(turns)

  return {
    turnStartIndices,
    sessionId: metadata.sessionId,
    version: metadata.version,
    gitBranch: metadata.gitBranch,
    cwd: metadata.cwd,
    slug: metadata.slug,
    name: "",
    model: metadata.model,
    turns: linkedTurns,
    stats: options?.skipStats ? createEmptySessionStats(linkedTurns.length) : computeStats(linkedTurns),
    rawMessages: options?.skipStats
      ? []
      : records as Array<{ type: string; [key: string]: unknown }>,
    branchedFrom: metadata.branchedFrom,
    agentKind: "codex" as const,
  }
}

export function parseCodexSession(jsonlText: string, options?: ParseSessionOptions): ParsedSession {
  const records = jsonlText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map(safeParseLine)
    .filter(isCodexRecord)
  const isInherited = inheritedHistoryFilter(records)
  const ownRecords = isInherited ? records.filter((record) => !isInherited(record)) : records

  const { turnStartIndices: _starts, ...session } = walkCodexRecords(
    ownRecords as readonly unknown[] as readonly Record<string, unknown>[],
    options,
  )
  return session
}

/**
 * Incrementally extend a parsed session with newly written lines.
 *
 * Rollout records carry cross-turn state (patch folding, collaboration agent
 * lifecycles, token roll-ups), so the whole transcript is re-parsed rather than
 * only its tail.
 */
export function appendCodexSession(existing: ParsedSession, newJsonlText: string): ParsedSession {
  const prefix = existing.rawMessages.map((record) => JSON.stringify(record)).join("\n")
  return parseCodexSession(prefix ? `${prefix}\n${newJsonlText}` : newJsonlText)
}

// ── Background-agent signals (collab) ───────────────────────────────────────
//
// Collaboration agents are spawned with spawn_agent, tracked through
// sub-agent activity events, and finish via wait_agent results, FINAL_ANSWER
// inter-agent messages, or interruption. A task_complete with spawned agents
// still running means the session is waiting on agents, not on the user.
// This mirrors the lifecycle rules in the full parser above, reduced to
// alive/done bookkeeping.

const TERMINAL_INTER_AGENT_TYPES = new Set(["FINAL_ANSWER", "ERROR", "FAILED", "INTERRUPTED"])

function codexPayloadText(payload: Record<string, unknown>): string {
  const content = payload.content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block): block is Record<string, unknown> => isObject(block) && block.type === "input_text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null
  try {
    const parsed = JSON.parse(value) as unknown
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function collectCodexBackgroundAgents(rawMessages: readonly RawRecord[]): AgentLaunch[] {
  // agentId → launch, kept after the agent finishes so the batch can count it
  const launched = new Map<string, { launchedAt: number; description: string; startedAt?: string }>()
  const alive = new Set<string>()
  const endedAt = new Map<string, number>() // agentId → index of the record that ended it
  const agentIdByPath = new Map<string, string>()
  const spawnCalls = new Map<string, string>() // call_id → task name
  const waitCalls = new Set<string>()
  const interruptCalls = new Map<string, string[]>() // call_id → target agent ids

  function markAlive(agentId: string, description: string, index: number, startedAt: string | undefined) {
    if (endedAt.has(agentId)) return
    alive.add(agentId)
    const launch = launched.get(agentId)
    if (!launch) launched.set(agentId, { launchedAt: index, description, startedAt })
    else if (!launch.description) launch.description = description
  }

  function markEnded(agentId: string, index: number) {
    if (!endedAt.has(agentId)) endedAt.set(agentId, index)
    alive.delete(agentId)
  }

  for (const [index, msg] of rawMessages.entries()) {
    const payload = isObject(msg.payload) ? msg.payload : null
    if (!payload) continue
    const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : undefined

    const activity = readSubAgentActivity(msg as CodexRecord)
    if (activity) {
      const { agentId, agentPath, kind, eventId } = activity
      const existingId = agentIdByPath.get(agentPath)
      const known = alive.has(agentId) || endedAt.has(agentId) || existingId !== undefined || spawnCalls.has(eventId)
      // Only a `started` event (or a previously known agent) establishes a child.
      if (kind !== "started" && !known) continue

      // Agent-id renumbering: a provisional id from the spawn output is
      // superseded by the thread id once activity events arrive.
      if (existingId && existingId !== agentId) {
        const prior = launched.get(existingId)
        launched.delete(existingId)
        const current = launched.get(agentId)
        if (prior && !current) launched.set(agentId, prior)
        else if (prior && current && !current.description) current.description = prior.description
        if (alive.delete(existingId)) markAlive(agentId, "", index, timestamp)
        const priorEnd = endedAt.get(existingId)
        if (priorEnd !== undefined) markEnded(agentId, priorEnd)
      }
      agentIdByPath.set(agentPath, agentId)

      if (kind === "interrupted" || kind === "completed") markEnded(agentId, index)
      else markAlive(agentId, spawnCalls.get(eventId) ?? "", index, timestamp)
      continue
    }

    if (msg.type !== "response_item") continue

    if (payload.type === "function_call" && typeof payload.call_id === "string") {
      const name = normalizeFunctionName(typeof payload.name === "string" ? payload.name : "")
      if (name === "spawn_agent") {
        const input = parseJsonObject(payload.arguments)
        spawnCalls.set(payload.call_id, typeof input?.task_name === "string" ? input.task_name : "")
      } else if (name === "wait_agent") {
        waitCalls.add(payload.call_id)
      } else if (name === "interrupt_agent") {
        const input = parseJsonObject(payload.arguments)
        const targets = [input?.agent_id, ...(Array.isArray(input?.agent_ids) ? input.agent_ids : [])]
          .filter((id): id is string => typeof id === "string")
        interruptCalls.set(payload.call_id, targets)
      }
      continue
    }

    if (payload.type === "function_call_output" && typeof payload.call_id === "string") {
      const callId = payload.call_id
      if (spawnCalls.has(callId)) {
        const output = parseJsonObject(payload.output)
        const agentId = typeof output?.agent_id === "string" ? output.agent_id : ""
        if (agentId) {
          markAlive(agentId, spawnCalls.get(callId) ?? "", index, timestamp)
          const agentPath = typeof output?.task_name === "string" ? output.task_name : ""
          if (agentPath && !agentIdByPath.has(agentPath)) agentIdByPath.set(agentPath, agentId)
        }
      } else if (waitCalls.has(callId)) {
        const output = parseJsonObject(payload.output)
        const statusMap = isObject(output?.status) ? output.status : {}
        for (const [agentId, status] of Object.entries(statusMap)) {
          const statusValue = isObject(status) ? status : {}
          const lifecycle = typeof statusValue.status === "string" ? statusValue.status : ""
          const isTerminal = typeof statusValue.completed === "string"
            || typeof statusValue.failed === "string"
            || typeof statusValue.error === "string"
            || typeof statusValue.interrupted === "string"
            || lifecycle === "completed" || lifecycle === "failed" || lifecycle === "interrupted"
          if (isTerminal) markEnded(agentId, index)
        }
      } else if (interruptCalls.has(callId)) {
        for (const agentId of interruptCalls.get(callId) ?? []) markEnded(agentId, index)
      }
      continue
    }

    if (payload.type === "agent_message" && typeof payload.author === "string") {
      const text = codexPayloadText(payload)
      const messageType = text.match(/^Message Type:\s*([^\r\n]+)/)?.[1]?.trim().toUpperCase() ?? ""
      if (!TERMINAL_INTER_AGENT_TYPES.has(messageType)) continue
      markEnded(agentIdByPath.get(payload.author) ?? payload.author, index)
    }
  }

  return [...launched.entries()].map(([agentId, { description, startedAt, launchedAt }]) => ({
    agent: { description, startedAt },
    launchedAt,
    endedAt: alive.has(agentId) ? undefined : endedAt.get(agentId) ?? launchedAt,
  }))
}

/** Derive status by walking backward through a rollout's records. */
export function deriveCodexSessionStatus(rawMessages: readonly RawRecord[]): SessionStatusInfo {
  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const msg = rawMessages[i]

    if (msg.type === "event_msg") {
      const payload = msg.payload as { type?: string; message?: string } | undefined
      switch (payload?.type) {
        case "task_complete": {
          const failure = turnFailure(payload as Record<string, unknown>)
          if (failure) {
            return { status: "completed", terminalReason: failure.reason === "not_signed_in" ? "authentication_failed" : "turn_failed", failure }
          }
          // The turn ended, but spawned collab agents may still be running.
          return awaitingAgentsStatus(collectCodexBackgroundAgents(rawMessages)) ?? { status: "completed" }
        }
        case "task_started":
          return { status: "processing" }
        case "agent_message":
          return { status: "thinking" }
        case "token_count":
          continue
      }
    }

    if (msg.type === "response_item") {
      const payload = msg.payload as { type?: string; name?: string; role?: string } | undefined
      if (!payload) continue

      if (payload.type === "function_call") {
        if (payload.name === "send_message_to_user_async") return { status: "thinking" }
        return { status: "tool_use", toolName: payload.name ? normalizeFunctionName(payload.name) : payload.name }
      }
      if (payload.type === "message") {
        if (payload.role === "assistant") return { status: "thinking" }
        if (payload.role === "user") return { status: "processing" }
      }
    }
  }

  return { status: "idle" }
}

// ── Branching ──────────────────────────────────────────────────────────────

/**
 * A branch keeps the `session_meta` record, renamed and pointed back at its
 * origin. The copied lines keep their origin's timestamps, so `at` is what
 * tells them from the branch's own.
 */
export function brandCodexBranch(
  firstRecord: Record<string, unknown>,
  sessionId: string,
  turnIndex: number | null,
  branchedAt: number,
): { record: Record<string, unknown>; originalId: string } {
  const payload = isObject(firstRecord.payload) ? { ...firstRecord.payload } : {}
  const originalId = typeof payload.id === "string" ? payload.id : ""
  payload.id = sessionId
  payload.branchedFrom = { sessionId: originalId, turnIndex, at: new Date(branchedAt).toISOString() }
  return { record: { ...firstRecord, payload }, originalId }
}

// ── Turn boundaries ─────────────────────────────────────────────────────────

/**
 * Indexes at which a turn starts.
 *
 * A rollout writes the `turn_context` record that configures a turn *before*
 * the user message that opens it, so the boundary reported is that context
 * record: cutting at the user message alone would strand a context line
 * belonging to a turn that no longer exists.
 */
export function codexTurnBoundaries(
  records: readonly Record<string, unknown>[],
): number[] {
  // Derived from the parser's own walk, not a second predicate, so the cut can
  // never land somewhere the parser does not consider a turn start. Stats are
  // skipped because only the indexes are wanted.
  return walkCodexRecords(records, { skipStats: true }).turnStartIndices
}

/**
 * Where a page may start: each turn boundary, moved back over a `compacted`
 * record, whose note the next turn carries, and the world-state snapshots the
 * walk skips.
 */
export function codexPageCuts(records: readonly Record<string, unknown>[]): number[] {
  return cutsBeforeBoundaries(
    codexTurnBoundaries(records),
    records,
    (record) => record.type === "compacted" || record.type === "world_state",
  )
}
