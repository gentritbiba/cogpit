// @vitest-environment node
/**
 * Compressed transcripts read as the plain bytes they hold: every frame of a
 * multi-frame archive, and pages that follow the offsets the previous page
 * gave, the same as the plain file's.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ServerResponse } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createZstdCompress, zstdCompressSync } from "node:zlib"
import { formatFor } from "../../../shared/session/agents"
import { openTranscript, readFully, readTranscriptBuffer, readTranscriptStart, statTranscript, transcriptLines } from "../../agents/transcriptFile"
import { serveTranscript } from "../../routes/projects/transcriptPages"

let dir: string
let written = 0

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-transcript-archive-"))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function writeArchive(frames: Buffer[]): Promise<string> {
  const filePath = join(dir, `rollout-${written++}.jsonl.zst`)
  await writeFile(filePath, Buffer.concat(frames))
  return filePath
}

/** A frame without its size, as a streaming compressor writes it. */
async function streamedFrame(text: string): Promise<Buffer> {
  const compressor = createZstdCompress()
  const chunks: Buffer[] = []
  compressor.on("data", (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise((resolve) => compressor.on("end", resolve))
  compressor.end(Buffer.from(text))
  await done
  return Buffer.concat(chunks)
}

async function allLines(filePath: string): Promise<string[]> {
  const lines: string[] = []
  for await (const line of transcriptLines(filePath)) lines.push(line)
  return lines
}

describe("a multi-frame archive", () => {
  const parts = ["abc\n", "defghijk\n", '{"third":"frame ✓"}\n']
  const text = parts.join("")

  it.each([
    ["declare their sizes", async () => parts.map((part) => zstdCompressSync(Buffer.from(part)))],
    ["leave their sizes out", async () => Promise.all(parts.map(streamedFrame))],
  ])("reads every frame, arriving in one input chunk, when the frames %s", async (_label, frames) => {
    const filePath = await writeArchive(await frames())
    const bytes = Buffer.from(text)

    await expect(statTranscript(filePath)).resolves.toMatchObject({ size: bytes.length })
    expect((await readTranscriptBuffer(filePath)).toString()).toBe(text)
    expect(await allLines(filePath)).toEqual(text.split("\n").filter(Boolean))
    expect((await readTranscriptStart(filePath, 6)).toString()).toBe("abc\nde")
    const handle = await openTranscript(filePath)
    try {
      expect((await readFully(handle, 2, 6)).toString()).toBe(text.slice(2, 8))
      expect((await readFully(handle, 10, bytes.length)).toString()).toBe(text.slice(10))
    } finally {
      await handle.close()
    }
  })
})

// ── Pages ─────────────────────────────────────────────────────────────────────

const at = (second: number) => new Date(Date.UTC(2026, 11, 2, 9, 0, second)).toISOString()
const record = (type: string, payload: Record<string, unknown>, second: number) => JSON.stringify({ timestamp: at(second), type, payload })

/** A rollout well past an archive's kept end: 300 turns of bulky tool output. */
function rolloutLines(): string[] {
  const lines = [
    record("session_meta", { id: "paged", cli_version: "0.170.0", cwd: "/code/paged" }, 0),
    record("turn_context", { model: "gpt-5.5", cwd: "/code/paged" }, 0),
  ]
  for (let turn = 0; turn < 300; turn++) {
    lines.push(
      record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `prompt ${turn}` }] }, turn),
      record("response_item", { type: "function_call", call_id: `call-${turn}`, name: "shell", arguments: "{}" }, turn),
      record("response_item", { type: "function_call_output", call_id: `call-${turn}`, output: `${turn} ${"résultat ".repeat(3000)}` }, turn),
      record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: `done ${turn}` }] }, turn),
    )
  }
  return lines
}

function responseRecorder(): ServerResponse & { body: string } {
  const recorder = { statusCode: 200, body: "", setHeader() {}, end(body: string) { recorder.body = body } }
  return recorder as unknown as ServerResponse & { body: string }
}

/** Every page of a transcript, from its tail back, each asked for at the offset the page before it gave. */
async function pages(filePath: string, unit: "lines" | "turns"): Promise<unknown[]> {
  const format = formatFor("codex")
  const size: Record<string, string> = unit === "turns" ? { unit } : {}
  const responses: unknown[] = []
  let params = new URLSearchParams({ tail: "20", ...size })
  for (let page = 0; page < 1000; page++) {
    const res = responseRecorder()
    await serveTranscript(res, filePath, params, format, { dirName: "codex__paged", fileName: "rollout.jsonl" })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as { byteOffset: number; hasMore: boolean }
    responses.push(body)
    if (!body.hasMore) return responses
    params = new URLSearchParams({ before: String(body.byteOffset), count: "20", ...size })
  }
  throw new Error("Paging did not end")
}

describe("paging an archive", () => {
  const lines = rolloutLines()
  const text = `${lines.join("\n")}\n`
  let plain: string
  let singleFrame: string
  let multiFrame: string

  beforeAll(async () => {
    plain = join(dir, "paged.jsonl")
    await writeFile(plain, text)
    singleFrame = await writeArchive([zstdCompressSync(Buffer.from(text))])
    const third = Math.floor(lines.length / 3)
    multiFrame = await writeArchive([lines.slice(0, third), lines.slice(third, 2 * third), lines.slice(2 * third)]
      .map((part) => zstdCompressSync(Buffer.from(`${part.join("\n")}\n`))))
    expect(Buffer.byteLength(text)).toBeGreaterThan(2 * 4 * 1024 * 1024)
  })

  it.each(["lines", "turns"] as const)("follows each page's offset back to the start, as the plain file does, by %s", async (unit) => {
    const expected = await pages(plain, unit) as Array<{ byteOffset: number }>
    // Some page is asked for at an offset before the archive's kept end.
    const keptEnd = Buffer.byteLength(text) - 4 * 1024 * 1024
    expect(expected.slice(0, -1).some((page) => page.byteOffset < keptEnd)).toBe(true)
    expect(await pages(singleFrame, unit)).toEqual(expected)
    expect(await pages(multiFrame, unit)).toEqual(expected)
  })
})
