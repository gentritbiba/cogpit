// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { zstdCompressSync } from "node:zlib"
import {
  LineBuilder,
  openTranscript,
  readInitialContent,
  readTranscriptBuffer,
  readTranscriptStart,
  readTranscriptText,
  readWholeFile,
  splitTranscriptLines,
  statTranscript,
  TranscriptTooLargeError,
  transcriptLines,
  transcriptReadStream,
  uncompressedTranscriptName,
} from "../../agents/transcriptFile"
import { readHeadLines, readTranscriptHead } from "../../agents/transcriptHead"

const LINES = Array.from({ length: 2000 }, (_, index) => JSON.stringify({ index, text: `line ${index} ${"x".repeat(40)}` }))
const CONTENT = `${LINES.join("\n")}\n`

let dir: string
let plain: string
let compressed: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-transcript-file-"))
  plain = join(dir, "rollout.jsonl")
  compressed = join(dir, "archived.jsonl.zst")
  await writeFile(plain, CONTENT)
  await writeFile(compressed, zstdCompressSync(Buffer.from(CONTENT)))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("transcript files", () => {
  it("names a compressed transcript by its plain name", () => {
    expect(uncompressedTranscriptName("a/rollout-x.jsonl.zst")).toBe("a/rollout-x.jsonl")
    expect(uncompressedTranscriptName("a/rollout-x.jsonl")).toBe("a/rollout-x.jsonl")
  })

  it.each([["plain", () => plain], ["compressed", () => compressed]])("reads a %s transcript as its decompressed bytes", async (_label, path) => {
    const filePath = path()
    expect(await readTranscriptText(filePath)).toBe(CONTENT)
    expect((await statTranscript(filePath)).size).toBe(Buffer.byteLength(CONTENT))
    expect((await readTranscriptStart(filePath, 100)).toString()).toBe(CONTENT.slice(0, 100))
    const head = CONTENT.slice(0, 200)
    expect(await readHeadLines(filePath, 200)).toEqual(head.slice(0, head.lastIndexOf("\n")).split("\n"))

    const handle = await openTranscript(filePath)
    try {
      const buffer = Buffer.alloc(50)
      const position = CONTENT.length - 30
      const { bytesRead } = await handle.read(buffer, 0, 50, position)
      expect(buffer.subarray(0, bytesRead).toString()).toBe(CONTENT.slice(position))
      expect((await handle.stat()).size).toBe(Buffer.byteLength(CONTENT))
    } finally {
      await handle.close()
    }

    const streamed: string[] = []
    for await (const line of createInterface({ input: transcriptReadStream(filePath).setEncoding("utf8") })) streamed.push(line)
    expect(streamed).toEqual(LINES)
  })

  it("reads a compressed transcript's head as it reads a plain one's, without holding the rest", async () => {
    const head = await readTranscriptHead(compressed)
    expect(head).toEqual(await readTranscriptHead(plain))
    expect(head).toMatchObject({ isPartialRead: true, size: Buffer.byteLength(CONTENT) })
  })

  it("rejects cleanly when a compressed transcript is gone", async () => {
    const missing = join(dir, "decompressed-on-resume.jsonl.zst")
    await expect(readTranscriptStart(missing, 100)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readHeadLines(missing, 100)).rejects.toMatchObject({ code: "ENOENT" })
    await expect((async () => {
      for await (const _chunk of transcriptReadStream(missing)) void _chunk
    })()).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function collect(lines: AsyncIterable<Buffer>): Promise<string[]> {
  const out: string[] = []
  for await (const line of lines) out.push(line.toString("utf-8"))
  return out
}

/** `bytes` handed over in pieces cut at `cuts`. */
async function* inPieces(bytes: Buffer, cuts: number[]): AsyncGenerator<Buffer> {
  let from = 0
  for (const cut of [...cuts, bytes.length]) {
    yield bytes.subarray(from, cut)
    from = cut
  }
}

describe("transcript lines", () => {
  // Blank lines, a multi-byte character on each side of a newline, and a last line with no newline.
  const TEXT = '{"a":"één"}\n\n{"b":"🚀 x"}\n{"c":"日本"}\n\n\n{"d":"tail ✓"}'
  const BYTES = Buffer.from(TEXT)
  const EXPECTED = TEXT.split("\n").filter(Boolean)

  it("gives the lines a whole-file split gives, wherever the chunks are cut", async () => {
    for (let first = 0; first <= BYTES.length; first++) {
      for (const second of [first, first + 1, first + 3, BYTES.length]) {
        const cuts = second > first && second < BYTES.length ? [first, second] : [first]
        expect(await collect(splitTranscriptLines(inPieces(BYTES, cuts)))).toEqual(EXPECTED)
      }
    }
  })

  it("gives every byte as its own chunk the same lines", async () => {
    const cuts = Array.from({ length: BYTES.length - 1 }, (_, index) => index + 1)
    expect(await collect(splitTranscriptLines(inPieces(BYTES, cuts)))).toEqual(EXPECTED)
  })

  it("skips a line longer than the limit, keeps the lines around it and says it skipped one", async () => {
    const long = `{"big":"${"x".repeat(100)}"}`
    const bytes = Buffer.from(`{"before":1}\n${long}\n{"after":2}\n${long}`)
    for (const cuts of [[], [20], [20, 60, 90], [13, 14]]) {
      let skipped = 0
      expect(await collect(splitTranscriptLines(inPieces(bytes, cuts), 50, () => skipped++))).toEqual(['{"before":1}', '{"after":2}'])
      expect(skipped).toBe(2)
    }
  })

  it.each([["plain", () => plain], ["compressed", () => compressed]])("streams a %s transcript's lines", async (_label, path) => {
    const streamed: string[] = []
    for await (const line of transcriptLines(path())) streamed.push(line)
    expect(streamed).toEqual(LINES)
  })
})

describe("one line's bytes", () => {
  const bytes = (text: string) => Buffer.from(text)

  it("joins a line's pieces read forward or backward", () => {
    const forward = new LineBuilder(100)
    forward.add(bytes("ab"))
    forward.add(bytes("cd"))
    expect(forward.end(bytes("ef"))?.toString()).toBe("abcdef")
    const backward = new LineBuilder(100)
    backward.add(bytes("ef"), true)
    backward.add(bytes("cd"), true)
    expect(backward.end(bytes("ab"), true)?.toString()).toBe("abcdef")
  })

  it("drops a line past the limit and copies none of the rest of it", () => {
    const line = new LineBuilder(10)
    line.add(bytes("123456"))
    const [over, rest, tail] = [bytes("7890ab"), Buffer.alloc(1024 * 1024), bytes("tail")]
    const copies = vi.spyOn(Buffer, "from")
    try {
      line.add(over)
      line.add(rest)
      expect(line.end(tail)).toBeNull()
      expect(copies).not.toHaveBeenCalled()
    } finally {
      copies.mockRestore()
    }
    // The next line starts clean.
    expect(line.end(bytes("next"))?.toString()).toBe("next")
  })

  it("gives no line for an empty one or one that ends past the limit", () => {
    const line = new LineBuilder(4)
    expect(line.end(Buffer.alloc(0))).toBeNull()
    line.add(bytes("abc"))
    expect(line.end(bytes("de"))).toBeNull()
    expect(line.end(bytes("abcde"))).toBeNull()
  })
})

describe("whole transcript reads", () => {
  it.each([["plain", () => plain], ["compressed", () => compressed]])("refuses a %s transcript past the limit", async (_label, path) => {
    const size = Buffer.byteLength(CONTENT)
    await expect(readTranscriptBuffer(path(), size)).resolves.toHaveLength(size)
    await expect(readTranscriptBuffer(path(), size - 1)).rejects.toBeInstanceOf(TranscriptTooLargeError)
  })

  it("reads any file whole as its plain bytes, a .zst name included, and refuses it past the limit", async () => {
    const named = join(dir, "notes.zst")
    await writeFile(named, "not an archive\n")
    expect((await readWholeFile(named)).toString()).toBe("not an archive\n")
    await expect(readWholeFile(named, 4)).rejects.toBeInstanceOf(TranscriptTooLargeError)
  })

  it("sends a started session's transcript only while it is small", async () => {
    await expect(readInitialContent(plain)).resolves.toBe(CONTENT)
    // Sparse: past the cap without taking the disk space, and never read.
    const large = join(dir, "forked.jsonl")
    const handle = await open(large, "w")
    try {
      await handle.truncate(17 * 2 ** 20)
    } finally {
      await handle.close()
    }
    await expect(readInitialContent(large)).resolves.toBeUndefined()
    // A transcript not written yet still fails, so a start can poll for it.
    await expect(readInitialContent(join(dir, "not-yet.jsonl"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})
