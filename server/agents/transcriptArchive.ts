import { open, type FileHandle } from "node:fs/promises"
import { pipeline, Readable } from "node:stream"
import { createZstdDecompress } from "node:zlib"

/**
 * Compressed transcripts (`.jsonl.zst`), read without holding them inflated.
 *
 * An archive is read as it was when it was opened: its frames are found from
 * their headers within the length measured then, each frame is inflated by
 * its own decoder from positional reads of that frame's bytes, and a frame's
 * output stops at the size it declares. A zstd frame has no random access, so
 * a range inflates its frame from the start; whole frames before it are
 * skipped. A read from the start finds frames as it goes; only a caller that
 * needs the total size walks them all. The end of each archive is kept once
 * read, so status and tail pages stay cheap.
 */

/** Read size for streamed passes: at the 64 KiB default a pass over a large transcript runs half again slower. */
export const STREAM_CHUNK_BYTES = 1024 * 1024
/** How much of an archive's end is kept once read: the status scan, tail pages and the watch all read there. */
export const ARCHIVE_TAIL_BYTES = 4 * 1024 * 1024
const TAIL_ENTRIES = 8

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
const RLE_BLOCK = 1
const RESERVED_BLOCK = 3
/** Header reads take this much at a time, so walking blocks never reads the frames they head. */
const HEADER_WINDOW_BYTES = 4096

/** The subset of a `FileHandle` transcript readers use; an archive's reads and size are of its inflated bytes. */
export interface TranscriptHandle {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  stat(): Promise<{ size: number; mtimeMs: number; ino: number; dev: number }>
  close(): Promise<void>
}

/** Up to `length` bytes from `position`, fewer only where a read gives nothing more. */
export async function readFully(handle: Pick<TranscriptHandle, "read">, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buf, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return buf.subarray(0, filled)
}

/** One zstd frame: its compressed bytes `[start, end)` and the size it inflates to, when known. */
interface Frame {
  start: number
  end: number
  size: number | null
}

interface Archive {
  fh: FileHandle
  /** Changes whenever the archive does, so nothing learned of one version is used for another. */
  version: string
  /** The compressed length measured when it was opened; nothing past it is read. */
  length: number
  mtimeMs: number
  ino: number
  dev: number
}

/** The bytes `[start, end)` of an open file by position: a reader that stops early leaves the handle open. */
async function* bytesOf(fh: FileHandle, start: number, end: number): AsyncGenerator<Buffer> {
  for (let at = start; at < end;) {
    const buffer = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, end - at))
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, at)
    if (bytesRead === 0) return
    yield buffer.subarray(0, bytesRead)
    at += bytesRead
  }
}

/** One frame's inflated bytes, by a decoder of its own, cut at the size it declares. */
async function* inflateFrame(fh: FileHandle, frame: Frame): AsyncGenerator<Buffer> {
  const output = pipeline(Readable.from(bytesOf(fh, frame.start, frame.end)), createZstdDecompress(), () => {})
  let left = frame.size ?? Number.POSITIVE_INFINITY
  try {
    for await (const chunk of output) {
      if (left <= 0) break
      const piece = (chunk as Buffer).subarray(0, left)
      left -= piece.length
      yield piece
    }
  } finally {
    output.destroy()
  }
}

/** The frames of an archive, found one at a time from their headers. */
async function* framesOf(archive: Archive): AsyncGenerator<Frame> {
  const { fh, length } = archive
  let windowStart = 0
  let window = Buffer.alloc(0)
  const bytesAt = async (position: number, count: number): Promise<Buffer> => {
    if (position < windowStart || position + count > windowStart + window.length) {
      window = await readFully(fh, position, Math.max(0, Math.min(Math.max(count, HEADER_WINDOW_BYTES), length - position)))
      windowStart = position
      if (window.length < count) throw new Error("The archive ends inside a frame header")
    }
    return window.subarray(position - windowStart, position - windowStart + count)
  }

  let position = 0
  while (position < length) {
    const magic = (await bytesAt(position, 4)).readUInt32LE(0)
    if (((magic & SKIPPABLE_MAGIC_MASK) >>> 0) === SKIPPABLE_MAGIC) {
      position += 8 + (await bytesAt(position + 4, 4)).readUInt32LE(0)
      continue
    }
    if (magic !== ZSTD_MAGIC) throw new Error("Not a zstd archive")
    const start = position
    const flags = (await bytesAt(position + 4, 1))[0]
    const singleSegment = (flags >> 5) & 1
    const sizeField = flags >> 6
    const sizeBytes = sizeField === 0 ? singleSegment : [1, 2, 4, 8][sizeField]
    const sizeAt = position + 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][flags & 3]
    let size: number | null = null
    if (sizeBytes > 0) {
      const field = await bytesAt(sizeAt, sizeBytes)
      size = sizeBytes === 1 ? field[0]
        : sizeBytes === 2 ? field.readUInt16LE(0) + 256
          : sizeBytes === 4 ? field.readUInt32LE(0)
            : Number(field.readBigUInt64LE(0))
    }
    position = sizeAt + sizeBytes
    for (let last = 0; !last;) {
      const block = await bytesAt(position, 3)
      const header = block[0] | (block[1] << 8) | (block[2] << 16)
      const type = (header >> 1) & 3
      if (type === RESERVED_BLOCK) throw new Error("Not a zstd archive")
      last = header & 1
      position += 3 + (type === RLE_BLOCK ? 1 : header >> 3)
    }
    if ((flags >> 2) & 1) position += 4
    if (position > length) throw new Error("The archive ends inside a frame")
    yield { start, end: position, size }
  }
  if (position > length) throw new Error("The archive ends inside a frame")
}

/** Each archive path's frames with their sizes, for the version they were read from. */
const layouts = new Map<string, { version: string; frames: Frame[]; size: number }>()

/** Every frame with its size, a frame that leaves its size out counted by inflating it once per version. */
async function layoutOf(filePath: string, archive: Archive): Promise<{ frames: Frame[]; size: number }> {
  const known = layouts.get(filePath)
  if (known?.version === archive.version) return known
  const frames: Frame[] = []
  let size = 0
  for await (const frame of framesOf(archive)) {
    if (frame.size === null) {
      frame.size = 0
      for await (const chunk of inflateFrame(archive.fh, { ...frame, size: null })) frame.size += chunk.length
    }
    frames.push(frame)
    size += frame.size
  }
  const layout = { version: archive.version, frames, size }
  layouts.set(filePath, layout)
  return layout
}

async function openArchiveFile(filePath: string): Promise<Archive> {
  const fh = await open(filePath, "r")
  try {
    const stat = await fh.stat()
    return { fh, version: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`, length: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, dev: stat.dev }
  } catch (error) {
    await fh.close()
    throw error
  }
}

/** The inflated bytes from `from` on, each chunk with its offset; frames of known size wholly before `from` are skipped. */
async function* inflatedFrom(fh: FileHandle, frames: AsyncIterable<Frame> | Iterable<Frame>, from: number): AsyncGenerator<{ at: number; chunk: Buffer }> {
  let at = 0
  for await (const frame of frames) {
    if (frame.size !== null && at + frame.size <= from) {
      at += frame.size
      continue
    }
    const frameStart = at
    for await (const chunk of inflateFrame(fh, frame)) {
      yield { at, chunk }
      at += chunk.length
    }
    if (frame.size !== null) at = frameStart + frame.size
  }
}

/** An archive's inflated size and mtime, without inflating it when its frames declare their sizes. */
export async function statArchive(filePath: string): Promise<{ size: number; mtimeMs: number }> {
  const archive = await openArchiveFile(filePath)
  try {
    return { size: (await layoutOf(filePath, archive)).size, mtimeMs: archive.mtimeMs }
  } finally {
    await archive.fh.close()
  }
}

/** Copies `[position, position + length)` out of `chunks`, which must not start past `position`; returns the bytes copied. */
async function copyRange(
  chunks: AsyncIterator<{ at: number; chunk: Buffer }>,
  current: { at: number; chunk: Buffer },
  target: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  let copied = 0
  while (copied < length) {
    const want = position + copied
    // A frame that inflated short of its declared size leaves nothing to give here.
    if (want < current.at) break
    if (want >= current.at + current.chunk.length) {
      const next = await chunks.next()
      if (next.done) break
      current.at = next.value.at
      current.chunk = next.value.chunk
      continue
    }
    const from = want - current.at
    copied += current.chunk.copy(target, offset + copied, from, Math.min(current.chunk.length, from + length - copied))
  }
  return copied
}

/** The last `ARCHIVE_TAIL_BYTES` of each recently read archive version, newest last. */
const tails = new Map<string, { start: number; data: Buffer }>()

function keepTail(version: string, tail: { start: number; data: Buffer }): void {
  tails.delete(version)
  tails.set(version, tail)
  for (const old of tails.keys()) {
    if (tails.size <= TAIL_ENTRIES) break
    tails.delete(old)
  }
}

/** Passes `chunks` on, keeping the archive's last `ARCHIVE_TAIL_BYTES` as they go by, so a pass through the end fills the tail cache. */
async function* keepingTail(version: string, size: number, chunks: AsyncIterable<{ at: number; chunk: Buffer }>): AsyncGenerator<{ at: number; chunk: Buffer }> {
  const start = Math.max(0, size - ARCHIVE_TAIL_BYTES)
  let tail: Buffer | null = null
  let filled = 0
  for await (const item of chunks) {
    const from = Math.max(item.at, start)
    if (!tails.has(version) && from < item.at + item.chunk.length) {
      tail ??= Buffer.allocUnsafe(size - start)
      filled += item.chunk.copy(tail, from - start, from - item.at)
      if (filled === tail.length) keepTail(version, { start, data: tail })
    }
    yield item
  }
}

/**
 * An archive as a handle on its inflated bytes, as they were when it was
 * opened. A read going on from where the previous one ended continues the
 * same pass, through the end too; any other read in the last
 * `ARCHIVE_TAIL_BYTES` comes from memory, inflating that end once if it is
 * not kept yet, and any other earlier read starts a pass over.
 */
export async function openArchive(filePath: string): Promise<TranscriptHandle> {
  const archive = await openArchiveFile(filePath)
  let layout: { frames: Frame[]; size: number }
  try {
    layout = await layoutOf(filePath, archive)
  } catch (error) {
    await archive.fh.close()
    throw error
  }
  const { size } = layout
  const passFrom = (start: number) => keepingTail(archive.version, size, inflatedFrom(archive.fh, layout.frames, start))
  let reading: { chunks: AsyncGenerator<{ at: number; chunk: Buffer }>; current: { at: number; chunk: Buffer } } | null = null
  const stopReading = async () => {
    await reading?.chunks.return(undefined)
    reading = null
  }
  /** The kept end, inflating it once when it is not kept yet. */
  const tailOf = async () => {
    if (!tails.has(archive.version)) {
      for await (const item of passFrom(Math.max(0, size - ARCHIVE_TAIL_BYTES))) void item
    }
    return tails.get(archive.version) ?? null
  }
  return {
    async read(buffer, offset, length, position) {
      const start = Math.min(Math.max(position, 0), size)
      const wanted = Math.min(length, size - start)
      if (wanted <= 0) return { bytesRead: 0 }
      if (!reading || reading.current.at > start) {
        const tail = start >= size - ARCHIVE_TAIL_BYTES ? await tailOf() : null
        if (tail) return { bytesRead: tail.data.copy(buffer, offset, start - tail.start, start - tail.start + wanted) }
        await stopReading()
        reading = { chunks: passFrom(start), current: { at: 0, chunk: Buffer.alloc(0) } }
      }
      return { bytesRead: await copyRange(reading.chunks, reading.current, buffer, offset, wanted, start) }
    },
    stat: async () => ({ size, mtimeMs: archive.mtimeMs, ino: archive.ino, dev: archive.dev }),
    async close() {
      await stopReading()
      await archive.fh.close()
    },
  }
}

/** An archive's whole inflated content, or null when it inflates past `limit`. */
export async function readArchive(filePath: string, limit: number): Promise<Buffer | null> {
  const archive = await openArchiveFile(filePath)
  try {
    const layout = await layoutOf(filePath, archive)
    if (layout.size > limit) return null
    const chunks: Buffer[] = []
    for await (const { chunk } of inflatedFrom(archive.fh, layout.frames, 0)) chunks.push(chunk)
    return Buffer.concat(chunks)
  } finally {
    await archive.fh.close()
  }
}

/** Inflated bytes from the start, finding frames as it goes, so a prefix costs only the frames it reaches. */
async function* archiveChunks(filePath: string): AsyncGenerator<Buffer> {
  const archive = await openArchiveFile(filePath)
  try {
    for await (const { chunk } of inflatedFrom(archive.fh, framesOf(archive), 0)) yield chunk
  } finally {
    await archive.fh.close()
  }
}

/** An archive's inflated bytes as a stream, as they were when it was opened. */
export function archiveStream(filePath: string): Readable {
  return Readable.from(archiveChunks(filePath), { objectMode: false })
}
