import { createReadStream } from "node:fs"
import { open, stat } from "node:fs/promises"
import type { Readable } from "node:stream"
import { archiveStream, openArchive, readArchive, readFully, statArchive, STREAM_CHUNK_BYTES, type TranscriptHandle } from "./transcriptArchive"

export { readFully, type TranscriptHandle } from "./transcriptArchive"

/**
 * Transcripts an agent has stopped writing may be stored zstd-compressed as
 * `<name>.jsonl.zst`. Every reader goes through this module so a compressed
 * transcript reads exactly like a plain one: offsets, sizes and lines all refer
 * to the decompressed bytes.
 */

const COMPRESSED_SUFFIX = ".zst"

/**
 * The most of a transcript any reader holds whole, as one Buffer or string:
 * V8's longest string, so whatever fits decodes under Node too. Bun 1.3
 * aborts the whole process, rather than throwing, on a text `readFile` of a
 * file past 2 GiB.
 */
export const WHOLE_TRANSCRIPT_LIMIT = 2 ** 29 - 24

/** Refuses a transcript too large for a reader that holds it whole. */
export class TranscriptTooLargeError extends Error {
  constructor(limit: number) {
    super(`The transcript is larger than ${Math.round(limit / 2 ** 20)} MB, too large to read whole`)
    this.name = "TranscriptTooLargeError"
  }
}

/** The longest line any reader holds, the bound `readResultBody` puts on one line too; a longer line is skipped. */
export const MAX_LINE_BYTES = 128 * 1024 * 1024

export function isCompressedTranscript(filePath: string): boolean {
  return filePath.endsWith(COMPRESSED_SUFFIX)
}

/** The name a transcript has uncompressed, so both forms share one address. */
export function uncompressedTranscriptName(fileName: string): string {
  return isCompressedTranscript(fileName) ? fileName.slice(0, -COMPRESSED_SUFFIX.length) : fileName
}

/**
 * Whether a directory entry is a transcript, given its siblings:
 * mid-compression both forms exist, and the plain one is current.
 */
export function isListableTranscript(name: string, siblings: ReadonlySet<string>): boolean {
  const plainName = uncompressedTranscriptName(name)
  if (!plainName.endsWith(".jsonl")) return false
  return plainName === name || !siblings.has(plainName)
}

export async function openTranscript(filePath: string): Promise<TranscriptHandle> {
  return isCompressedTranscript(filePath) ? openArchive(filePath) : open(filePath, "r")
}

/** Up to `byteLimit` leading bytes, inflating no further than that. */
export async function readTranscriptStart(filePath: string, byteLimit: number): Promise<Buffer> {
  if (!isCompressedTranscript(filePath)) {
    const fh = await open(filePath, "r")
    try {
      return await readFully(fh, 0, byteLimit)
    } finally {
      await fh.close()
    }
  }

  const output = transcriptReadStream(filePath)
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of output) {
      chunks.push(chunk as Buffer)
      total += (chunk as Buffer).length
      if (total >= byteLimit) break
    }
  } finally {
    output.destroy()
  }
  return Buffer.concat(chunks).subarray(0, byteLimit)
}

/** The transcript's content as a stream, for readers that never hold it whole. */
export function transcriptReadStream(filePath: string): Readable {
  return isCompressedTranscript(filePath) ? archiveStream(filePath) : createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES })
}

const NEWLINE = 0x0a
const EMPTY = Buffer.alloc(0)

/**
 * One line's bytes, gathered as it arrives in pieces and joined once when it
 * ends. A line past `limit` is dropped as it passes it, and the rest of it up
 * to its delimiter is never copied; `onDropped` hears of each such line. Kept
 * pieces are copies, so a line held between reads never pins the buffer it
 * was read into.
 */
export class LineBuilder {
  private pieces: Buffer[] = []
  private bytes = 0
  private dropping = false

  constructor(
    private readonly limit = MAX_LINE_BYTES,
    private readonly onDropped: () => void = () => {},
  ) {}

  /** Splits the next chunk of a forward read: each line it completes goes to `onLine`, the rest is kept for the next chunk. */
  feed(chunk: Buffer, onLine: (line: Buffer) => void): void {
    let from = 0
    for (let newline = chunk.indexOf(NEWLINE); newline !== -1; newline = chunk.indexOf(NEWLINE, from)) {
      const line = this.end(chunk.subarray(from, newline))
      if (line) onLine(line)
      from = newline + 1
    }
    this.add(chunk.subarray(from))
  }

  /** Adds the line's next piece; `backward` when the line is read from its end toward its start. */
  add(piece: Buffer, backward = false): void {
    if (this.dropping || piece.length === 0) return
    this.bytes += piece.length
    if (this.bytes > this.limit) {
      this.dropping = true
      this.pieces = []
      return
    }
    const kept = Buffer.from(piece)
    if (backward) this.pieces.unshift(kept)
    else this.pieces.push(kept)
  }

  /** Adds the line's last piece and starts the next line: the whole line, or null when it was empty or too long. */
  end(piece: Buffer, backward = false): Buffer | null {
    const length = this.bytes + piece.length
    const dropped = this.dropping || length > this.limit
    if (dropped) this.onDropped()
    const line = dropped || length === 0 ? null
      : this.bytes === 0 ? piece
        : Buffer.concat(backward ? [piece, ...this.pieces] : [...this.pieces, piece], length)
    this.pieces = []
    this.bytes = 0
    this.dropping = false
    return line
  }
}

/**
 * The non-empty lines of a byte stream, as bytes. A line past `lineLimit` is
 * skipped, and `onSkipped` hears of it.
 */
export async function* splitTranscriptLines(
  chunks: AsyncIterable<Buffer>,
  lineLimit = MAX_LINE_BYTES,
  onSkipped?: () => void,
): AsyncGenerator<Buffer> {
  const builder = new LineBuilder(lineLimit, onSkipped)
  for await (const chunk of chunks) {
    const lines: Buffer[] = []
    builder.feed(chunk, (line) => lines.push(line))
    yield* lines
  }
  const last = builder.end(EMPTY)
  if (last) yield last
}

/** Every non-empty line of a transcript as bytes, streamed so the file is never held whole. */
export function transcriptLineBuffers(filePath: string, onSkipped?: () => void): AsyncGenerator<Buffer> {
  return splitTranscriptLines(transcriptReadStream(filePath), MAX_LINE_BYTES, onSkipped)
}

/** Every non-empty line of a transcript, streamed so the file is never held whole; `onSkipped` hears of each line too long to hold. */
export async function* transcriptLines(filePath: string, onSkipped?: () => void): AsyncGenerator<string> {
  for await (const line of transcriptLineBuffers(filePath, onSkipped)) yield line.toString("utf-8")
}

/**
 * Any file whole, as it is on disk, refused with `TranscriptTooLargeError`
 * past `limit` bytes. Its size and its bytes come from one open handle.
 */
export async function readWholeFile(filePath: string, limit = WHOLE_TRANSCRIPT_LIMIT): Promise<Buffer> {
  const fh = await open(filePath, "r")
  try {
    const { size } = await fh.stat()
    if (size > limit) throw new TranscriptTooLargeError(limit)
    return await readFully(fh, 0, size)
  } finally {
    await fh.close()
  }
}

/** The whole transcript, refused with `TranscriptTooLargeError` past `limit` bytes. */
export async function readTranscriptBuffer(filePath: string, limit = WHOLE_TRANSCRIPT_LIMIT): Promise<Buffer> {
  if (!isCompressedTranscript(filePath)) return readWholeFile(filePath, limit)
  const data = await readArchive(filePath, limit)
  if (!data) throw new TranscriptTooLargeError(limit)
  return data
}

export async function readTranscriptText(filePath: string): Promise<string> {
  return (await readTranscriptBuffer(filePath)).toString("utf-8")
}

/**
 * Cap on a started session's `initialContent`. Only older clients read it,
 * and a fresh transcript is far smaller; past it they load the tail instead.
 */
export const INITIAL_CONTENT_LIMIT = 16 * 2 ** 20

/** A just-started session's transcript, or undefined when it is too large to send whole. */
export async function readInitialContent(filePath: string): Promise<string | undefined> {
  try {
    return (await readTranscriptBuffer(filePath, INITIAL_CONTENT_LIMIT)).toString("utf-8")
  } catch (error) {
    if (error instanceof TranscriptTooLargeError) return undefined
    throw error
  }
}

/** Size and mtime, with the size of the decompressed content. */
export async function statTranscript(filePath: string): Promise<{ size: number; mtimeMs: number }> {
  return isCompressedTranscript(filePath) ? statArchive(filePath) : stat(filePath)
}
