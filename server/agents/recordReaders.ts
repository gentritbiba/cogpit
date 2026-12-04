import { AGENT_KINDS, type AgentKind } from "../../shared/session/agent-descriptors"
import { isRecord } from "../../shared/objects"
import { isSyntheticModel } from "../../shared/session/claude"
import { codexPromptText } from "../../shared/session/codex"

/**
 * Per-agent readers for single transcript records, for the scans in
 * `server/sessionMetadata.ts` that walk a file line by line without knowing
 * which agent wrote it. Their record vocabularies are disjoint, so a record is
 * offered to every reader and at most one answers.
 */

interface AgentRecordReader {
  readonly kind: AgentKind
  /** Reasoning effort a record declares for the turn it belongs to. */
  effort(record: Record<string, unknown>): string | null
  /** The model a record says the session runs on. */
  model(record: Record<string, unknown>): string | null
  /** Cheap substring test: only a line containing one of these can be a prompt. */
  readonly userMessageMarkers: readonly string[]
  /** Text of a prompt someone typed, or null for any other record. */
  userMessageText(record: Record<string, unknown>): string | null
  /**
   * Whether a prompt on this raw line may be put together from pieces, so its
   * text can hold a phrase the line never holds in one piece.
   */
  joinsPromptText(line: string): boolean
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

/** Strip `<tag>…</tag>` wrappers Claude Code puts around injected context. */
function stripTaggedBlocks(text: string): string {
  return text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, "").trim()
}

/** A closing tag as raw JSON can write it: `</`, `<\/` or either half as a `\u` escape. */
const CLOSING_TAG = /(?:<|\\u003c)(?:\\?\/|\\u002f)/i

/** Whether `line` holds `part` at least `count` times. */
function holdsTimes(line: string, part: string, count: number): boolean {
  for (let at = line.indexOf(part); at !== -1; at = line.indexOf(part, at + part.length)) {
    if (--count === 0) return true
  }
  return false
}

const claudeReader: AgentRecordReader = {
  kind: "claude",
  // Every assistant record is tagged with the effort that turn ran at.
  effort: (record) => record.type === "assistant" ? nonEmpty(record.effort) : null,
  model(record) {
    if (record.type !== "assistant" || record.isSidechain === true || !isRecord(record.message)) return null
    const model = nonEmpty(record.message.model)
    return model && !isSyntheticModel(model) ? model : null
  },
  userMessageMarkers: ['"user"'],
  userMessageText(record) {
    if (record.type !== "user" || record.isMeta) return null
    const content = isRecord(record.message) ? record.message.content : undefined
    if (typeof content === "string") return stripTaggedBlocks(content)
    if (!Array.isArray(content)) return ""
    let text = ""
    for (const block of content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        text += stripTaggedBlocks(block.text) + " "
      }
    }
    return text.trim()
  },
  // Text blocks are joined with spaces and tagged blocks cut out; each text block names "text" twice.
  joinsPromptText: (line) => line.includes('"user"') && (CLOSING_TAG.test(line) || holdsTimes(line, '"text"', 3)),
}

const codexReader: AgentRecordReader = {
  kind: "codex",
  // Effort is recorded per turn; newer CLI versions moved it under `thread_settings`.
  effort(record) {
    if (record.type !== "turn_context" || !isRecord(record.payload)) return null
    const { payload } = record
    const direct = nonEmpty(payload.effort)
    if (direct) return direct
    const settings = isRecord(payload.thread_settings) ? payload.thread_settings : null
    return nonEmpty(settings?.reasoning_effort)
  },
  model: (record) => record.type === "turn_context" && isRecord(record.payload) ? nonEmpty(record.payload.model) : null,
  // Older CLIs also echo each prompt as an `event_msg` `user_message`.
  userMessageMarkers: ['"role":"user"', '"user_message"'],
  userMessageText: (record) => codexPromptText(record) || null,
  // Blocks are joined with newlines, which a searchable phrase never holds.
  joinsPromptText: () => false,
}

const copilotReader: AgentRecordReader = {
  kind: "copilot",
  effort(record) {
    if (
      (record.type !== "session.start"
        && record.type !== "session.resume"
        && record.type !== "session.model_change")
      || !isRecord(record.data)
    ) return null
    return nonEmpty(record.data.reasoningEffort ?? record.data.effort)
  },
  model(record) {
    // A sub-agent's records carry its own model, not the session's.
    if (!isRecord(record.data) || (typeof record.agentId === "string" && record.agentId)) return null
    const { data } = record
    switch (record.type) {
      case "session.start":
      case "session.resume": return nonEmpty(data.selectedModel)
      case "session.auto_mode_resolved": return nonEmpty(data.chosenModel)
      case "session.model_change": return nonEmpty(data.newModel)
      case "session.shutdown": return nonEmpty(data.currentModel)
      case "assistant.turn_start":
      case "assistant.turn_end":
      case "assistant.message":
      case "assistant.usage": return nonEmpty(data.model)
      default: return null
    }
  },
  userMessageMarkers: ['"user.message"'],
  userMessageText(record) {
    if (record.type !== "user.message") return null
    // Sub-agent prompts carry an agentId; only the user's own count.
    if (typeof record.agentId === "string" && record.agentId) return null
    const data = isRecord(record.data) ? record.data : null
    return typeof data?.content === "string" ? data.content.trim() : ""
  },
  joinsPromptText: () => false,
}

const READERS: Readonly<Record<AgentKind, AgentRecordReader>> = Object.freeze({
  acp: claudeReader,
  antigravity: claudeReader,
  claude: claudeReader,
  codex: codexReader,
  copilot: copilotReader,
})

/** Whether a raw line may hold a prompt put together from pieces, whichever agent wrote it. */
export function promptMayBeJoined(line: string): boolean {
  return AGENT_KINDS.some((kind) => READERS[kind].joinsPromptText(line))
}

/** The model a record names, whichever agent wrote it. */
export function modelFromRecord(record: Record<string, unknown>): string | null {
  for (const kind of AGENT_KINDS) {
    const model = READERS[kind].model(record)
    if (model) return model
  }
  return null
}

/** The effort a record declares, whichever agent wrote it. */
export function effortFromRecord(record: Record<string, unknown>): string | null {
  for (const kind of AGENT_KINDS) {
    const effort = READERS[kind].effort(record)
    if (effort) return effort
  }
  return null
}

/**
 * The prompt text on a transcript line, or null when the line is not a user
 * prompt. Malformed lines and lines that cannot be prompts cost no parse.
 */
export function userMessageTextFromLine(line: string): string | null {
  const candidates = AGENT_KINDS.filter((kind) =>
    READERS[kind].userMessageMarkers.some((marker) => line.includes(marker)),
  )
  if (candidates.length === 0) return null
  let record: unknown
  try {
    record = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(record)) return null
  for (const kind of candidates) {
    const text = READERS[kind].userMessageText(record)
    if (text !== null) return text
  }
  return null
}
