// @vitest-environment node
/**
 * A transcript is measured and read from one open file: a file that grows or
 * is replaced between the two never reaches a reader that checked its size.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { appendFileSync, renameSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdCompressSync } from "node:zlib"
import { randomBytes } from "node:crypto"
import { readTranscriptBuffer, statTranscript, transcriptLines } from "../../agents/transcriptFile"
import { readTranscriptHead } from "../../agents/transcriptHead"

/**
 * A change made once, right after the next measurement of a file, by path or
 * by open handle; and, while `shortReads` is set, handles that give at most
 * two bytes a read.
 */
const race = vi.hoisted(() => ({ after: null as ((path: string) => void) | null, shortReads: false }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const measured = <T>(path: string, value: T): T => {
    const change = race.after
    race.after = null
    change?.(path)
    return value
  }
  return {
    ...actual,
    stat: async (path: string) => measured(path, await actual.stat(path)),
    open: async (path: string, flags?: string) => {
      const handle = await actual.open(path, flags)
      const stat = handle.stat.bind(handle)
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>
      return Object.assign(handle, {
        stat: async () => measured(path, await stat()),
        read: (buffer: Buffer, offset: number, length: number, position: number) => read(buffer, offset, race.shortReads ? Math.min(length, 2) : length, position),
      })
    },
  }
})

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-transcript-races-"))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("a transcript changing while it is read", () => {
  it("reads a small head from the file it measured, never what grew after", async () => {
    const filePath = join(dir, "growing.jsonl")
    const original = '{"type":"user","n":1}\n{"type":"user","n":2}\n'
    await writeFile(filePath, original)
    race.after = (path) => appendFileSync(path, `${JSON.stringify({ pad: "x".repeat(128 * 1024) })}\n`)

    await expect(readTranscriptHead(filePath)).resolves.toEqual({
      lines: original.split("\n").filter(Boolean),
      isPartialRead: false,
      size: original.length,
    })
  })

  // Windows refuses to rename over a file that is open, so the race cannot happen there.
  it.skipIf(process.platform === "win32")("reads a compressed transcript whole from the archive it measured, not one put in its place", async () => {
    const filePath = join(dir, "rollout.jsonl.zst")
    const replacement = join(dir, "replacement.jsonl.zst")
    await writeFile(filePath, zstdCompressSync(Buffer.from("first version\n")))
    await writeFile(replacement, zstdCompressSync(Buffer.from(`${"second version, much longer ".repeat(100)}\n`)))
    race.after = (path) => renameSync(replacement, path)

    expect((await readTranscriptBuffer(filePath)).toString()).toBe("first version\n")
  })

  it("reads an archive whose handle gives two bytes a read", async () => {
    const filePath = join(dir, "short-reads.jsonl.zst")
    const parts = ['{"first":1}\n', '{"second":2}\n']
    await writeFile(filePath, Buffer.concat(parts.map((part) => zstdCompressSync(Buffer.from(part)))))
    race.shortReads = true
    try {
      expect((await readTranscriptBuffer(filePath)).toString()).toBe(parts.join(""))
      await expect(statTranscript(filePath)).resolves.toMatchObject({ size: Buffer.byteLength(parts.join("")) })
    } finally {
      race.shortReads = false
    }
  })

  describe("an archive a frame is appended to", () => {
    // Past one input read compressed, so a reader going to the end of the file would reach the new frame.
    const original = `${randomBytes(1536 * 1024).toString("base64").match(/.{1,100}/g)!.join("\n")}\n`
    const appended = zstdCompressSync(Buffer.from('{"appended":true}\n'))
    let written = 0
    const archiveFrameAppended = async () => {
      const filePath = join(dir, `appended-${written++}.jsonl.zst`)
      await writeFile(filePath, zstdCompressSync(Buffer.from(original)))
      race.after = (path) => appendFileSync(path, appended)
      return filePath
    }

    it("is read whole as it was measured", async () => {
      expect((await readTranscriptBuffer(await archiveFrameAppended())).toString()).toBe(original)
    })

    it("streams its lines as it was measured", async () => {
      const lines: string[] = []
      for await (const line of transcriptLines(await archiveFrameAppended())) lines.push(line)
      expect(lines).toEqual(original.split("\n").filter(Boolean))
    })

    it("reports the size it was measured at", async () => {
      await expect(statTranscript(await archiveFrameAppended())).resolves.toMatchObject({ size: Buffer.byteLength(original) })
    })
  })
})
