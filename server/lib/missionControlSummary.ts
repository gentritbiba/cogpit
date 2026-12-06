/**
 * Incremental per-session summaries for the Mission Control grid.
 *
 * Live session files grow constantly, so an mtime-keyed cache would miss on
 * exactly the sessions the grid cares about. Each file instead keeps a running
 * accumulator plus the byte offset already folded into it, and a poll reads only
 * the bytes appended since last time. A rewritten file — one that shrank, or
 * whose bytes before the resume point changed — drops its accumulator and is
 * read from the start again.
 */

import { computeNetDiff } from "../../shared/diff-utils"
import {
  asRecordOrEmpty,
  createAccumulator,
  str,
  type SessionAccumulator,
} from "../agents/summaryAccumulator"
import { foldSummaryEntry } from "../agents/summaryFolds"
import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { isCompressedTranscript, LineBuilder, openTranscript, readFully, type TranscriptHandle } from "../agents/transcriptFile"
import { recencyCache } from "./recencyCache"
import type {
  MissionControlCurrentTool,
  MissionControlFileChange,
  MissionControlSummary,
} from "../../shared/contracts/missionControl"

/** Changed files listed per card before collapsing into "+N more". */
const MAX_FILES_LISTED = 4

interface CacheEntry {
  /** The file `acc` was folded from; a file replaced at the same path starts over. */
  fileId: string
  /** Bytes of the file already folded into `acc`. */
  parsedBytes: number
  /**
   * The trailing line that did not end in a newline yet, held up to the line
   * limit; a longer one is skipped through its newline.
   *
   * Bytes, not a string: a poll can land mid-character, and decoding the two
   * halves separately turns one multi-byte character into two U+FFFDs. That
   * survives JSON.parse, so it silently corrupts display text — and if the
   * mangled text is a file path, the file gets two entries and its +/- counts
   * are computed over split histories.
   */
  pending: LineBuilder
  /** The bytes just before `parsedBytes`, to prove the file was only appended to. */
  anchor: Buffer
  acc: SessionAccumulator
  /** Built payload, reused until new bytes arrive. */
  summary: MissionControlSummary | null
}

/**
 * How many bytes before the resume offset are re-read each poll to confirm the
 * file was appended to rather than rewritten.
 *
 * Size alone only catches a rewrite that shrank the file; one that lands larger
 * would keep an accumulator describing content that is gone. The file *head* is
 * useless for this — every JSONL line starts with the same keys, so two
 * different files share a head. The bytes immediately before the resume point
 * are deep in the content and differ as soon as anything upstream changed.
 */
const ANCHOR_BYTES = 64

/**
 * One accumulator per transcript, shared by every caller: the route picks the
 * sessions a caller may see and annotates their cards. A grid polls a couple
 * dozen sessions every few seconds, so every open grid stays warm, up to the
 * ceiling.
 */
const cache = recencyCache<CacheEntry>({ capacity: 200, inUseMs: 60_000, ceiling: 1_000 })

function foldLine(acc: SessionAccumulator, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return

  let entry: Record<string, unknown>
  try {
    entry = asRecordOrEmpty(JSON.parse(trimmed))
  } catch {
    return
  }

  const timestamp = str(entry.timestamp)
  if (timestamp) {
    acc.startedAt ??= timestamp
    acc.lastEventAt = timestamp
  }

  foldSummaryEntry(acc, entry)
}

function buildFiles(acc: SessionAccumulator): Pick<MissionControlSummary, "files" | "filesTotal"> {
  const all: MissionControlFileChange[] = []
  let additions = 0
  let deletions = 0

  for (const [path, ops] of acc.files) {
    const net = computeNetDiff(ops)
    if (net.addCount === 0 && net.delCount === 0) continue
    all.push({ path, additions: net.addCount, deletions: net.delCount })
    additions += net.addCount
    deletions += net.delCount
  }

  all.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
  return {
    files: all.slice(0, MAX_FILES_LISTED),
    filesTotal: { count: all.length, additions, deletions },
  }
}

function toSummary(sessionId: string, acc: SessionAccumulator): MissionControlSummary {
  const started = acc.startedAt ? Date.parse(acc.startedAt) : NaN
  const last = acc.lastEventAt ? Date.parse(acc.lastEventAt) : NaN
  const elapsedMs =
    Number.isFinite(started) && Number.isFinite(last) ? Math.max(0, last - started) : 0

  // The newest still-unresolved tool call is what the agent is doing right now.
  let currentTool: MissionControlCurrentTool | null = null
  for (const pending of acc.pendingToolUses.values()) currentTool = pending

  return {
    sessionId,
    model: acc.model,
    startedAt: acc.startedAt,
    lastEventAt: acc.lastEventAt,
    elapsedMs,
    turnCount: acc.turnCount,
    tokens: { ...acc.tokens, total: acc.tokens.input + acc.tokens.output },
    context: acc.context,
    currentTool,
    toolTrail: [...acc.toolTrail],
    totalToolCalls: acc.totalToolCalls,
    ...buildFiles(acc),
    lastAssistantText: acc.lastAssistantText,
    lastToolErrored: acc.lastToolErrored,
  }
}

const EMPTY = Buffer.alloc(0)
/** Bytes folded per read, so a long session's first summary never holds its whole transcript. */
const FOLD_CHUNK_BYTES = 4 * 1024 * 1024

/** Read `[from, to)` of a file, across short reads, stopping early only where the file ends. */
async function readAt(
  handle: TranscriptHandle,
  from: number,
  to: number,
): Promise<Buffer> {
  return to <= from ? EMPTY : readFully(handle, from, to - from)
}

/** Whether the bytes before `entry.parsedBytes` are still the ones it folded. */
async function stillAppendedTo(handle: TranscriptHandle, entry: CacheEntry): Promise<boolean> {
  const { parsedBytes, anchor } = entry
  return anchor.equals(await readAt(handle, Math.max(0, parsedBytes - ANCHOR_BYTES), parsedBytes))
}

/** Fold the bytes that follow `entry.parsedBytes`, completing the line its pending bytes began. */
function foldChunk(entry: CacheEntry, chunk: Buffer): void {
  entry.pending.feed(chunk, (line) => foldLine(entry.acc, line.toString("utf8")))
  entry.parsedBytes += chunk.length
  const tail = chunk.length >= ANCHOR_BYTES ? chunk : Buffer.concat([entry.anchor, chunk])
  entry.anchor = Buffer.from(tail.subarray(Math.max(0, tail.length - ANCHOR_BYTES)))
  entry.summary = null
}

type PathStamp = { dev: number; ino: number; size: number; mtimeMs: number }

/**
 * Whether the file a poll folded still holds the bytes the poll read from
 * `from` to `to` and the anchor before them. The path must still name the
 * file it named before the poll opened it, compared path against path, since
 * a path and a handle report device and inode from different sources on
 * Windows. An archive's handle reads it as it was opened, so its size and
 * mtime must be as they were too. A plain file that changed in place while
 * the poll read is asked through its own handle and that range read again
 * and compared, so an append is kept and a rewrite is not.
 */
async function foldStillHolds(
  filePath: string,
  handle: TranscriptHandle,
  opened: { size: number; mtimeMs: number },
  fold: { from: number; to: number; anchor: Buffer; digest: Buffer; before: PathStamp | null },
): Promise<boolean> {
  const atPath = await stat(filePath).catch(() => null)
  const { before } = fold
  if (!atPath || !before || atPath.dev !== before.dev || atPath.ino !== before.ino) return false
  if (isCompressedTranscript(filePath)) return atPath.size === before.size && atPath.mtimeMs === before.mtimeMs
  const now = await handle.stat()
  if (now.mtimeMs === opened.mtimeMs && now.size === opened.size) return true
  if (now.size < fold.to) return false
  if (!fold.anchor.equals(await readAt(handle, fold.from - fold.anchor.length, fold.from))) return false
  const again = createHash("sha1")
  for (let at = fold.from; at < fold.to; at += FOLD_CHUNK_BYTES) again.update(await readAt(handle, at, Math.min(fold.to, at + FOLD_CHUNK_BYTES)))
  return again.digest().equals(fold.digest)
}

/** The poll folding each path; another poll of it waits instead of folding the same bytes alongside. */
const folding = new Map<string, Promise<MissionControlSummary | null>>()

/**
 * Summarize one session file, reusing the cached accumulator and folding only
 * bytes appended since the previous call.
 */
export function summarizeSession(
  sessionId: string,
  filePath: string,
): Promise<MissionControlSummary | null> {
  const fold = () => summarizeNow(sessionId, filePath)
  const run = (folding.get(filePath) ?? Promise.resolve(null)).then(fold, fold)
  folding.set(filePath, run)
  const forget = () => {
    if (folding.get(filePath) === run) folding.delete(filePath)
  }
  void run.then(forget, forget)
  return run
}

async function summarizeNow(sessionId: string, filePath: string): Promise<MissionControlSummary | null> {
  // What the path names before it is opened, so a file replaced or rewritten from here on is seen.
  const before: PathStamp | null = await stat(filePath).catch(() => null)
  let handle: TranscriptHandle
  try {
    handle = await openTranscript(filePath)
  } catch {
    return null
  }

  try {
    // The size and the bytes come from the one file opened, never a newer one at the same path.
    const opened = await handle.stat()
    const { size, dev, ino } = opened
    const fileId = `${dev}:${ino}`
    let entry = cache.get(filePath)
    // The file was rewritten, not appended to, if it was replaced, if it
    // shrank, or if the bytes we already consumed are no longer the ones
    // sitting before our resume point.
    if (entry && (entry.fileId !== fileId || entry.parsedBytes > size || !await stillAppendedTo(handle, entry))) entry = undefined
    if (!entry) {
      entry = { fileId, parsedBytes: 0, pending: new LineBuilder(), anchor: EMPTY, acc: createAccumulator(), summary: null }
      cache.set(filePath, entry)
    }

    const from = entry.parsedBytes
    const anchor = entry.anchor
    const read = createHash("sha1")
    while (entry.parsedBytes < size) {
      const chunk = await readAt(handle, entry.parsedBytes, Math.min(size, entry.parsedBytes + FOLD_CHUNK_BYTES))
      if (chunk.length === 0) break
      read.update(chunk)
      foldChunk(entry, chunk)
    }
    // A rewrite made while this poll read can leave a fold of two contents
    // that no later anchor catches, so a fold the file no longer backs goes.
    if (!await foldStillHolds(filePath, handle, opened, { from, to: entry.parsedBytes, anchor, digest: read.digest(), before })) {
      cache.delete(filePath)
      return null
    }

    entry.summary ??= toSummary(sessionId, entry.acc)
    return entry.summary
  } catch {
    // A poll that failed part way may have folded bytes it never showed to be the file's.
    cache.delete(filePath)
    return null
  } finally {
    await handle.close()
  }
}

/** Test seam — drops all cached accumulators. */
export function resetMissionControlCache(): void {
  cache.clear()
}
