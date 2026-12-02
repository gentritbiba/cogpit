import { formatForRecords, isAnyAgentNoiseLine } from "../shared/session/agents"
import { deriveSessionStatus, type SessionStatusInfo } from "../shared/session/sessionStatus"
import type { RawRecord } from "../shared/session/types"
import { storeFor } from "./agents"
import { effortFromRecord, modelFromRecord, userMessageTextFromLine } from "./agents/recordReaders"
import {
  classifyTailRecord,
  type AgentTailFormat,
  type TailMatch,
} from "./agents/tailRecords"
import { openTranscript, readTranscriptBuffer, statTranscript } from "./agents/transcriptFile"
import { readTranscriptHead } from "./agents/transcriptHead"
import type { SessionMeta } from "./agents/types"

// ── Session metadata extraction ─────────────────────────────────────

/**
 * Metadata for the session at `filePath`. The first record's shape names the
 * agent, and that agent's store reads the rest in whatever way its transcript
 * layout makes cheap.
 */
export async function getSessionMeta(filePath: string): Promise<SessionMeta> {
  const head = await readTranscriptHead(filePath)

  let firstParsed: { type?: unknown } | null = null
  if (head.lines.length > 0) {
    try {
      firstParsed = JSON.parse(head.lines[0]) as { type?: unknown }
    } catch {
      firstParsed = null
    }
  }

  const format = formatForRecords(firstParsed ? [firstParsed] : [])
  return storeFor(format.kind).readSessionMeta(filePath, head)
}

/** A session's title as its transcript gives it: set by hand, else generated, else its first prompt or slug. */
export function sessionMetaTitle(meta: SessionMeta): string {
  return meta.customTitle || meta.aiTitle || meta.firstUserMessage || meta.slug || ""
}

const SCAN_CHUNK = 65536
const NEWLINE_BYTE = 0x0a

/**
 * Read the effort a session most recently ran at, scanning newest → oldest.
 *
 * Effort changes mid-session, so only the last record reflects current state.
 * Kept out of getSessionMeta because session listings render that for every row
 * and would pay this scan without using the result. Takes a path rather than a
 * session id because findJsonlPath lives in sessionPaths, which imports this
 * module — resolving here would make the cycle.
 */
export function readTranscriptEffort(filePath: string): Promise<string | null> {
  return readLatestSetting(filePath, (line) => line.includes("effort") || line.includes("Effort"), effortFromRecord)
}

/** The model a session most recently ran on, scanning newest → oldest like `readTranscriptEffort`. */
export function readTranscriptModel(filePath: string): Promise<string | null> {
  return readLatestSetting(filePath, (line) => line.includes("odel"), modelFromRecord)
}

/** The newest value `read` finds on a line that passes the cheap `mayHold` test. */
async function readLatestSetting(
  filePath: string,
  mayHold: (line: string) => boolean,
  read: (record: Record<string, unknown>) => string | null,
): Promise<string | null> {
  let fileStat: { size: number }
  try {
    fileStat = await statTranscript(filePath)
  } catch {
    return null
  }

  const fh = await openTranscript(filePath)
  try {
    let cursor = fileStat.size
    // Held as bytes, not text: a chunk boundary can fall inside a multi-byte
    // character, so only whole lines are ever decoded.
    let leftover = Buffer.alloc(0)

    // No scan cap. An agent that records a setting once per turn can push the
    // only such record megabytes away from the end of a long turn; any fixed
    // budget silently returns null on exactly those sessions.
    while (cursor > 0) {
      const readSize = Math.min(SCAN_CHUNK, cursor)
      cursor -= readSize
      const buf = Buffer.alloc(readSize)
      const { bytesRead } = await fh.read(buf, 0, readSize, cursor)
      const chunk = Buffer.concat([buf.subarray(0, bytesRead), leftover])

      const firstNewline = chunk.indexOf(NEWLINE_BYTE)
      if (cursor > 0 && firstNewline === -1) {
        // One line longer than a chunk; keep accumulating toward its start.
        leftover = chunk
        continue
      }
      // Below the first newline is a partial line until we reach the head.
      leftover = cursor > 0 ? chunk.subarray(0, firstNewline) : Buffer.alloc(0)

      const body = cursor > 0 ? chunk.subarray(firstNewline + 1) : chunk
      const lines = body.toString("utf-8").split("\n")
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]
        if (!line || !mayHold(line)) continue
        let record: unknown
        try {
          record = JSON.parse(line)
        } catch {
          continue
        }
        if (typeof record !== "object" || record === null) continue
        const value = read(record as Record<string, unknown>)
        if (value) return value
      }
    }
  } finally {
    await fh.close()
  }

  return null
}

/**
 * Read backward through a session JSONL to derive agent status.
 *
 * Scans in 4KB chunks from the tail, parsing one line at a time until it finds
 * a record that settles the verdict. This reads only as far as needed —
 * typically one chunk — and hands the result to the same deriveSessionStatus()
 * the client uses.
 *
 * Two phases. Until a turn-ending line is seen the transcript's agent is
 * unknown, so every tail format gets a look at each record; their record
 * vocabularies are disjoint, so at most one answers. A turn-ending line alone
 * cannot tell "done" from "waiting on background agents", so it names the agent
 * and switches the scan into a filtered phase that keeps reading — up to the
 * cap — but only collects lines that could still change that verdict.
 *
 * Noise lines are skipped unparsed and their bytes do not count toward the
 * scan cap, up to a hard limit on what is read.
 */
export async function getSessionStatus(filePath: string): Promise<SessionStatusInfo> {
  const CHUNK = 4096
  const MAX_SCAN_BYTES = 256 * 1024
  const MAX_READ_BYTES = 1024 * 1024
  try {
    const fileStat = await statTranscript(filePath)
    if (fileStat.size === 0) return { status: "idle" }

    const fh = await openTranscript(filePath)
    try {
      const meaningful: RawRecord[] = []
      let cursor = fileStat.size
      let leftover = ""
      let turnEnded: AgentTailFormat | null = null
      let needUserActivity = false

      /** Cheap string test that keeps the filtered phase from parsing irrelevant lines. */
      const isTailCandidate = (line: string, format: AgentTailFormat): boolean =>
        format.markers.some((marker) => line.includes(marker))
        || (needUserActivity && line.includes('"type":"user"'))

      let scanned = 0
      while (cursor > 0 && scanned < MAX_SCAN_BYTES && fileStat.size - cursor < MAX_READ_BYTES) {
        const readSize = Math.min(CHUNK, cursor)
        cursor -= readSize
        scanned += readSize
        const buf = Buffer.alloc(readSize)
        const { bytesRead } = await fh.read(buf, 0, readSize, cursor)
        const text = buf.subarray(0, bytesRead).toString("utf-8") + leftover

        // Split into lines, rightmost first
        const lines = text.split("\n")
        // First element may be partial if we didn't hit offset 0
        leftover = cursor > 0 ? lines[0] : ""
        const startIdx = cursor > 0 ? 1 : 0

        for (let i = lines.length - 1; i >= startIdx; i--) {
          const line = lines[i]
          if (!line) continue
          if (isAnyAgentNoiseLine(line)) {
            scanned -= line.length
            continue
          }
          // Filtered phase: skip lines that cannot change the verdict before
          // paying for a JSON parse.
          if (turnEnded && !isTailCandidate(line, turnEnded)) continue

          let record: RawRecord
          try { record = JSON.parse(line) } catch { continue }
          if (typeof record?.type !== "string") continue

          const match: TailMatch | null = turnEnded
            ? { format: turnEnded, verdict: turnEnded.classifyAfterTurnEnd(record) }
            : classifyTailRecord(record)
          if (!match) continue
          const { verdict } = match

          switch (verdict.kind) {
            case "ignore":
              continue
            case "final":
              return verdict.status
            case "keep":
              meaningful.unshift(record)
              if (verdict.sawUserActivity) needUserActivity = false
              continue
            case "answer":
              meaningful.unshift(record)
              return deriveSessionStatus(meaningful)
            case "answer-if-active": {
              meaningful.unshift(record)
              const status = deriveSessionStatus(meaningful)
              if (status.status !== "idle") return status
              continue
            }
            case "turn-end":
              meaningful.unshift(record)
              turnEnded = match.format
              needUserActivity = verdict.awaitUserActivity === true
              continue
          }
        }
      }

      // Exhausted chunks — derive from whatever we collected
      return meaningful.length > 0 ? deriveSessionStatus(meaningful) : { status: "idle" }
    } finally {
      await fh.close()
    }
  } catch {
    return { status: "idle" }
  }
}

/** A short excerpt of `text` around its first occurrence of `query`. */
function snippetAround(text: string, query: string): string {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(query.toLowerCase())
  const start = Math.max(0, idx - 30)
  const end = Math.min(text.length, idx + query.length + 70)
  const snippet = (start > 0 ? "..." : "") + text.slice(start, end).trim() + (end < text.length ? "..." : "")
  return snippet.slice(0, 150)
}

/**
 * Whether `query` is printable ASCII that no JSON writer escapes, so a record whose text holds
 * such a query holds it verbatim in its line, in some letter case.
 */
function verbatimInJson(query: string): boolean {
  return /^[\x20-\x7e]+$/.test(query) && !/["\\/<>&']/.test(query)
}
/** The only characters whose lower case holds ASCII letters (İ, the Kelvin sign). */
const LOWERING_INTO_ASCII = [Buffer.from("\u0130"), Buffer.from("\u212a")]

function firstMatchingPrompt(lines: Iterable<string>, query: string): string | null {
  const q = query.toLowerCase()
  for (const line of lines) {
    const text = userMessageTextFromLine(line)
    if (text !== null && text.toLowerCase().includes(q)) return snippetAround(text, query)
  }
  return null
}

/** The lines holding `query` in any case, found in the raw bytes: one latin1 character per byte keeps offsets. */
function* linesHolding(content: Buffer, query: string): Generator<string> {
  const bytes = content.toString("latin1")
  const global = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
  let match: RegExpExecArray | null
  while ((match = global.exec(bytes)) !== null) {
    const start = bytes.lastIndexOf("\n", match.index) + 1
    const newline = bytes.indexOf("\n", match.index)
    const end = newline < 0 ? bytes.length : newline
    yield content.toString("utf-8", start, end)
    global.lastIndex = end + 1
  }
}

/**
 * Search all user messages in a session file for a query string.
 * Returns the first matching message snippet, or null if no match.
 */
export async function searchSessionMessages(
  filePath: string,
  query: string
): Promise<string | null> {
  let content: Buffer
  try {
    content = await readTranscriptBuffer(filePath)
  } catch {
    return null
  }

  // Only lines holding the query are decoded and parsed.
  const q = query.toLowerCase()
  if (verbatimInJson(q) && !LOWERING_INTO_ASCII.some((bytes) => content.includes(bytes))) {
    return firstMatchingPrompt(linesHolding(content, q), query)
  }
  return firstMatchingPrompt(content.toString("utf-8").split("\n"), query)
}
