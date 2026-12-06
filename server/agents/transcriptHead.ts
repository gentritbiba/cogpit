import { openTranscript, readFully, readTranscriptStart, transcriptLines } from "./transcriptFile"
import type { TranscriptHead } from "./types"

/** Bytes read from the head of a transcript, for metadata and for identity. */
export const HEAD_BYTES = 32768
/** Transcripts up to this size are read whole rather than by their head. */
const WHOLE_FILE_LIMIT = 65536

/** The whole lines in `buf`; one that filled `byteLimit` drops its trailing line, which may have been cut mid-record. */
function wholeLines(buf: Buffer, byteLimit: number): string[] {
  let text = buf.toString("utf-8")
  if (buf.length === byteLimit) {
    const lastNewline = text.lastIndexOf("\n")
    if (lastNewline >= 0) text = text.slice(0, lastNewline)
  }
  return text.split("\n").filter(Boolean)
}

/** Whole lines from the first `byteLimit` bytes of a file. */
export async function readHeadLines(filePath: string, byteLimit: number): Promise<string[]> {
  return wholeLines(await readTranscriptStart(filePath, byteLimit), byteLimit)
}

/**
 * The opening lines of a transcript — the whole file when it is small, the
 * first `HEAD_BYTES` (cut at a line boundary) when it is not. The size and
 * the bytes come from one open file, so a file growing in between cannot
 * pass for a small one.
 */
export async function readTranscriptHead(filePath: string): Promise<TranscriptHead> {
  const handle = await openTranscript(filePath)
  try {
    const { size } = await handle.stat()
    if (size <= WHOLE_FILE_LIMIT) {
      const content = await readFully(handle, 0, size)
      return { lines: content.toString("utf-8").split("\n").filter(Boolean), isPartialRead: false, size }
    }
    return { lines: wholeLines(await readFully(handle, 0, HEAD_BYTES), HEAD_BYTES), isPartialRead: true, size }
  } finally {
    await handle.close()
  }
}

/**
 * Every line of the transcript, the head's when it holds them all and streamed
 * from disk when it stopped short, calling `onLine` for each, a line too long
 * to hold included.
 */
export async function* allTranscriptLines(filePath: string, head: TranscriptHead, onLine: () => void): AsyncGenerator<string> {
  for await (const line of head.isPartialRead ? transcriptLines(filePath, onLine) : head.lines) {
    onLine()
    yield line
  }
}

/** The transcript's first line, whole however long it is, up to the longest line any reader holds. */
export async function readFirstLine(filePath: string): Promise<string | undefined> {
  for await (const line of transcriptLines(filePath)) return line
  return undefined
}
