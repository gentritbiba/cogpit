import { formatForRecords, isAnyAgentNoiseLine } from "../shared/session/agents"
import { deriveSessionStatus, type SessionStatusInfo } from "../shared/session/sessionStatus"
import type { RawRecord } from "../shared/session/types"
import { storeFor } from "./agents"
import { effortFromRecord, modelFromRecord, promptMayBeJoined, userMessageTextFromLine } from "./agents/recordReaders"
import {
  classifyTailRecord,
  type AgentTailFormat,
  type TailMatch,
} from "./agents/tailRecords"
import {
  isCompressedTranscript,
  LineBuilder,
  openTranscript,
  readFully,
  statTranscript,
  transcriptLineBuffers,
  type TranscriptHandle,
} from "./agents/transcriptFile"
import { ARCHIVE_TAIL_BYTES } from "./agents/transcriptArchive"
import { readFirstLine, readTranscriptHead } from "./agents/transcriptHead"
import type { SessionMeta } from "./agents/types"

// ── Session metadata extraction ─────────────────────────────────────

function parseRecord(line: string | undefined): { type?: unknown } | null {
  if (line === undefined) return null
  try {
    return JSON.parse(line) as { type?: unknown }
  } catch {
    return null
  }
}

/**
 * Metadata for the session at `filePath`. The first record's shape names the
 * agent, and that agent's store reads the rest in whatever way its transcript
 * layout makes cheap.
 */
export async function getSessionMeta(filePath: string): Promise<SessionMeta> {
  const head = await readTranscriptHead(filePath)
  // A first record longer than the head reaches it cut short; read it whole.
  let firstParsed = parseRecord(head.lines[0])
  if (!firstParsed && head.isPartialRead) firstParsed = parseRecord(await readFirstLine(filePath))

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

type SettingReader = (line: Buffer) => string | null

/** The value `read` finds on one line that passes the cheap `mayHold` test. */
function settingReader(
  mayHold: (line: string) => boolean,
  read: (record: Record<string, unknown>) => string | null,
): SettingReader {
  return (line) => {
    const text = line.toString("utf-8")
    if (!mayHold(text)) return null
    let record: unknown
    try {
      record = JSON.parse(text)
    } catch {
      return null
    }
    return typeof record === "object" && record !== null ? read(record as Record<string, unknown>) : null
  }
}

/**
 * The newest value `setting` finds reading lines from the end of the file back
 * to `floor`; undefined when none holds one. Held as bytes, not text: a chunk
 * boundary can fall inside a multi-byte character, so only whole lines are
 * ever decoded, and a line past the line limit is skipped uncopied.
 */
async function newestSettingBackTo(handle: TranscriptHandle, floor: number, setting: SettingReader): Promise<string | undefined> {
  let cursor = (await handle.stat()).size
  const line = new LineBuilder()
  while (cursor > floor) {
    const readSize = Math.min(SCAN_CHUNK, cursor - floor)
    cursor -= readSize
    const chunk = await readFully(handle, cursor, readSize)
    // Each newline, right to left, ends the line that follows it.
    let end = chunk.length
    for (let newline = chunk.lastIndexOf(NEWLINE_BYTE, end - 1); end > 0 && newline !== -1; newline = end > 0 ? chunk.lastIndexOf(NEWLINE_BYTE, end - 1) : -1) {
      const whole = line.end(chunk.subarray(newline + 1, end), true)
      end = newline
      const value = whole && setting(whole)
      if (value) return value
    }
    line.add(chunk.subarray(0, end), true)
  }
  // Only the file's own start ends its first line; above `floor` the line runs on.
  if (floor > 0) return undefined
  const first = line.end(Buffer.alloc(0), true)
  return (first && setting(first)) || undefined
}

/**
 * The newest value `read` finds on a line that passes the cheap `mayHold`
 * test. An archive reads only its end backward; past that it is read forward
 * once, keeping the last value, since every step back would inflate it again
 * from the start.
 */
async function readLatestSetting(
  filePath: string,
  mayHold: (line: string) => boolean,
  read: (record: Record<string, unknown>) => string | null,
): Promise<string | null> {
  const setting = settingReader(mayHold, read)
  let handle: TranscriptHandle
  try {
    handle = await openTranscript(filePath)
  } catch {
    return null
  }
  let floor = 0
  try {
    if (isCompressedTranscript(filePath)) floor = Math.max(0, (await handle.stat()).size - ARCHIVE_TAIL_BYTES)
    // No scan cap. An agent that records a setting once per turn can push the
    // only such record megabytes away from the end of a long turn; any fixed
    // budget silently returns null on exactly those sessions.
    const newest = await newestSettingBackTo(handle, floor, setting)
    if (newest !== undefined || floor === 0) return newest ?? null
  } finally {
    await handle.close()
  }
  let latest: string | null = null
  try {
    for await (const line of transcriptLineBuffers(filePath)) latest = setting(line) ?? latest
  } catch {
    return null
  }
  return latest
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
/**
 * A `\u` escape of a character that can match a printable query, which the
 * line's bytes do not show as itself: printable ASCII, or İ and the Kelvin
 * sign, which lower into it.
 */
const ESCAPED_MATCHABLE = /\\u(?:00[2-7][0-9a-f]|0130|212a)/i
/** The only characters whose lower case holds ASCII letters (İ, the Kelvin sign). */
const LOWERING_INTO_ASCII = [Buffer.from("\u0130"), Buffer.from("\u212a")]

/**
 * A cheap test on a line's raw bytes that passes every line whose user message
 * could hold `query`. A printable query is found verbatim in some letter case,
 * and one latin1 character per byte keeps multi-byte text from matching it;
 * a prompt put together from pieces is always decoded, since the phrase can
 * span them.
 */
function mayHoldQuery(query: string): (line: Buffer) => boolean {
  if (!verbatimInJson(query)) return () => true
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
  return (line) => {
    const bytes = line.toString("latin1")
    return pattern.test(bytes) || promptMayBeJoined(bytes) || ESCAPED_MATCHABLE.test(bytes)
      || LOWERING_INTO_ASCII.some((character) => line.includes(character))
  }
}

/**
 * Search all user messages in a session file for a query string, a line at a
 * time so a transcript of any size is never held whole.
 * Returns the first matching message snippet, or null if no match.
 */
export async function searchSessionMessages(
  filePath: string,
  query: string
): Promise<string | null> {
  const q = query.toLowerCase()
  // Only lines that may hold the query are decoded and parsed.
  const mayHold = mayHoldQuery(q)
  try {
    for await (const line of transcriptLineBuffers(filePath)) {
      if (!mayHold(line)) continue
      const text = userMessageTextFromLine(line.toString("utf-8"))
      if (text !== null && text.toLowerCase().includes(q)) return snippetAround(text, query)
    }
  } catch {
    return null
  }
  return null
}
