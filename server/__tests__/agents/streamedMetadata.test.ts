// @vitest-environment node
/**
 * Codex and Copilot list metadata is read a line at a time, so a transcript of
 * any size is never held whole. These tests hold the streamed results to what
 * the old whole-file read gave, and prove the large-file paths never reach a
 * whole-file reader.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWriteStream } from "node:fs"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { zstdCompressSync } from "node:zlib"
import { extractCodexMetadataFromLines, extractCodexMetadataFromLineStream } from "../../../shared/session/codex"
import { extractCopilotMetadataFromLines } from "../../../shared/session/copilot"
import { openTranscript, readFully, statTranscript } from "../../agents/transcriptFile"
import { readHeadLines, readTranscriptHead } from "../../agents/transcriptHead"
import { getSessionMeta, getSessionStatus, searchSessionMessages } from "../../sessionMetadata"

// The real readers, watched; whole-buffer zstd inflation can be capped so a
// small archive stands in for one too large to inflate whole.
const zstd = vi.hoisted(() => ({ cap: Number.POSITIVE_INFINITY }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})
vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>()
  return {
    ...actual,
    zstdDecompress: vi.fn((buffer: Buffer, options: { maxOutputLength?: number }, callback: (error: Error | null, result: Buffer) => void) =>
      actual.zstdDecompress(buffer, { ...options, maxOutputLength: Math.min(options.maxOutputLength ?? Number.POSITIVE_INFINITY, zstd.cap) }, callback)),
    createZstdDecompress: vi.fn(actual.createZstdDecompress),
  }
})

const { createZstdDecompress, zstdDecompress } = await import("node:zlib")
/** A streaming compressor, which leaves the frame's content size out. */
const realZstdCompress = (await vi.importActual<typeof import("node:zlib")>("node:zlib")).createZstdCompress

/** Bytes the read stream hands over at once; a line or character crossing it arrives in two chunks. */
const STREAM_CHUNK = 1024 * 1024

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-streamed-meta-"))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

afterEach(() => {
  zstd.cap = Number.POSITIVE_INFINITY
  vi.mocked(readFile).mockClear()
  vi.mocked(zstdDecompress).mockClear()
  vi.mocked(createZstdDecompress).mockClear()
})

let written = 0
async function writeTranscript(text: string, name = `session-${written++}.jsonl`): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, name.endsWith(".zst") ? zstdCompressSync(Buffer.from(text)) : text)
  return filePath
}

/** Whether a whole-file read ever named `filePath`. */
function readWhole(filePath: string): boolean {
  return vi.mocked(readFile).mock.calls.some(([path]) => path === filePath)
    || vi.mocked(zstdDecompress).mock.calls.length > 0
}

/** What the list read before: the whole file split into lines. */
function wholeFileLines(text: string): string[] {
  return text.split("\n").filter(Boolean)
}

const listFields = { aiTitle: "", customTitle: "", teamName: "", agentName: "" }

// ── Codex ─────────────────────────────────────────────────────────────────────

const at = (second: number) => new Date(Date.UTC(2026, 11, 2, 9, 0, second)).toISOString()

function codex(type: string, payload: Record<string, unknown>, second: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ timestamp: at(second), type, payload, ...extra })
}

function codexPrompt(text: string, second: number, extra: Record<string, unknown> = {}): string[] {
  return [
    codex("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] }, second, extra),
    codex("event_msg", { type: "user_message", message: text }, second, extra),
  ]
}

/** Enough turns to run past the read stream's first chunk. */
const CODEX_TURNS = 300

/**
 * A long rollout: an injected instructions prompt, model changes, prompts in
 * several scripts, bulky tool output, `item_completed` noise, a 🚀 split
 * across the read stream's first chunk boundary, and no final newline.
 */
function longCodexRollout(): string {
  const lines = [
    codex("session_meta", { id: "codex-long", cli_version: "0.170.0", cwd: "/code/big", git: { branch: "feat/huge" }, source: "cli" }, 0),
    codex("turn_context", { model: "gpt-5.4", cwd: "/code/big" }, 1),
    ...codexPrompt("# AGENTS.md instructions for /code/big\n\nbe brief", 1),
  ]
  for (let turn = 0; turn < CODEX_TURNS; turn++) {
    const second = 2 + turn
    if (turn === 25) lines.push(codex("turn_context", { model: "gpt-5.5", cwd: "/code/big" }, second))
    lines.push(
      ...codexPrompt(turn % 3 === 0 ? `Ünïcödé prompt ${turn} 日本語 ✓` : `prompt ${turn}: fix the build`, second),
      codex("response_item", { type: "function_call", call_id: `call-${turn}`, name: "shell", arguments: "{\"command\":[\"ls\"]}" }, second),
      codex("response_item", { type: "function_call_output", call_id: `call-${turn}`, output: `${"output é ".repeat(300)}` }, second),
      codex("event_msg", { type: "item_completed", item: { type: "AgentMessage", text: "x".repeat(200) } }, second),
      codex("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: `done ${turn}` }] }, second),
    )
  }
  return straddleChunkBoundary(lines).join("\n")
}

/** Pads the last tool output before the first chunk boundary so a 4-byte character sits across it. */
function straddleChunkBoundary(lines: string[]): string[] {
  const marker = "\"output\":\""
  let offset = 0
  let target: { index: number; valueAt: number } | null = null
  for (const [index, line] of lines.entries()) {
    const markerAt = line.indexOf(marker)
    const valueAt = offset + Buffer.byteLength(line.slice(0, markerAt + marker.length))
    if (markerAt >= 0 && valueAt <= STREAM_CHUNK - 2) target = { index, valueAt }
    offset += Buffer.byteLength(line) + 1
  }
  if (!target) throw new Error("No tool output starts before the chunk boundary")
  lines[target.index] = lines[target.index].replace(marker, `${marker}${"p".repeat(STREAM_CHUNK - 2 - target.valueAt)}🚀`)
  return lines
}

describe("streamed Codex metadata", () => {
  it("places a character across the read stream's chunk boundary", () => {
    const bytes = Buffer.from(longCodexRollout())
    expect(bytes.subarray(STREAM_CHUNK - 2, STREAM_CHUNK + 2).toString()).toBe("🚀")
  })

  it.each([
    ["plain", "rollout-long.jsonl"],
    ["compressed", "rollout-long.jsonl.zst"],
  ])("matches the whole-file read of a long %s rollout", async (_label, name) => {
    const text = longCodexRollout()
    const filePath = await writeTranscript(text, name)
    const lines = wholeFileLines(text)
    const meta = await getSessionMeta(filePath)
    expect(meta).toEqual({ ...extractCodexMetadataFromLines(lines), ...listFields, lineCount: lines.length })
    expect(meta).toMatchObject({ model: "gpt-5.4", firstUserMessage: "Ünïcödé prompt 0 日本語 ✓", lastUserMessage: "prompt 299: fix the build", turnCount: CODEX_TURNS })
  })

  it("streams a long rollout rather than reading it whole", async () => {
    const filePath = await writeTranscript(longCodexRollout())
    const head = await readTranscriptHead(filePath)
    expect(head.isPartialRead).toBe(true)
    await getSessionMeta(filePath)
    expect(readWhole(filePath)).toBe(false)
  })

  it("matches the whole-file read of a rollout small enough to read whole", async () => {
    const text = [
      codex("session_meta", { id: "codex-small", cli_version: "0.170.0", cwd: "/code/small" }, 0),
      codex("turn_context", { model: "gpt-5.5", cwd: "/code/small" }, 1),
      ...codexPrompt("one small prompt", 2),
    ].join("\n") + "\n"
    const filePath = await writeTranscript(text)
    const lines = wholeFileLines(text)
    expect(await getSessionMeta(filePath)).toEqual({ ...extractCodexMetadataFromLines(lines), ...listFields, lineCount: lines.length })
  })

  describe("a sub-agent's history copied from its parent", () => {
    const header = (start: number) => codex("session_meta", {
      id: "child",
      cwd: "/code/big",
      parent_thread_id: "parent",
      source: { subagent: { thread_spawn: { parent_thread_id: "parent", agent_path: "/root/worker" } } },
      subagent_history_start_ordinal: start,
    }, 0, { ordinal: 0 })
    const copied = [
      codex("session_meta", { id: "parent", cwd: "/code/big" }, 1, { ordinal: 1 }),
      ...codexPrompt("the parent's prompt", 2, { ordinal: 2 }),
    ]
    const own = codexPrompt("the child's task", 3, { ordinal: 4 })
    const stray = codex("turn_context", { model: "gpt-5.5", cwd: "/code/big" }, 0)

    it.each([
      ["leaves out the copy in one pass when the header comes first", [header(4), ...copied, ...own], 1],
      ["keeps everything when the boundary is past the last record", [header(9), ...copied, ...own], 1],
      ["reads again when the header follows another record", [stray, header(4), ...copied, ...own], 2],
      ["keeps everything without a boundary", [stray, ...copied, ...own], 1],
    ])("%s", async (_label, lines, passes) => {
      let reads = 0
      const streamed = await extractCodexMetadataFromLineStream(async function* () {
        reads++
        yield* lines
      })
      expect(streamed).toEqual(extractCodexMetadataFromLines(lines))
      expect(reads).toBe(passes)
    })
  })
})

// ── Copilot ───────────────────────────────────────────────────────────────────

function copilot(type: string, data: Record<string, unknown>, second: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, data, timestamp: at(second), ...extra })
}

function longCopilotTranscript(): string {
  const lines = [
    copilot("session.start", { sessionId: "copilot-long", copilotVersion: "1.0.90", selectedModel: "gpt-5", context: { cwd: "/code/copilot", branch: "main" } }, 0),
  ]
  for (let turn = 0; turn < 40; turn++) {
    const second = 1 + turn
    lines.push(
      copilot("user.message", { content: turn === 39 ? "  " : `copilot prompt ${turn} — ünïcödé` }, second),
      copilot("assistant.turn_start", { model: turn < 20 ? "gpt-5" : "claude-sonnet-4.6" }, second),
      copilot("tool.execution_start", { toolName: "shell", arguments: { command: "ls" } }, second),
      copilot("tool.execution_complete", { result: { content: "résultat ".repeat(300) } }, second),
      copilot("assistant.message", { content: `answer ${turn}` }, second, turn % 5 === 0 ? { agentId: "sub-agent" } : {}),
    )
    if (turn === 10) lines.push(copilot("session.title_changed", { title: "Streamed Copilot title" }, second))
    if (turn === 30) lines.push(copilot("session.context_changed", { cwd: "/code/copilot", branch: "feat/streamed" }, second))
  }
  lines.push(copilot("session.shutdown", { currentModel: "claude-sonnet-4.6" }, 60))
  return lines.join("\n")
}

describe("streamed Copilot metadata", () => {
  it("matches the whole-file read of a long transcript, without reading it whole", async () => {
    const text = longCopilotTranscript()
    const filePath = await writeTranscript(text)
    expect((await readTranscriptHead(filePath)).isPartialRead).toBe(true)
    vi.mocked(readFile).mockClear()
    const lines = wholeFileLines(text)
    const meta = await getSessionMeta(filePath)
    expect(meta).toEqual({ ...extractCopilotMetadataFromLines(lines), ...listFields, lineCount: lines.length })
    expect(meta).toMatchObject({ name: "Streamed Copilot title", gitBranch: "feat/streamed", turnCount: 40, lastUserMessage: "copilot prompt 38 — ünïcödé" })
    expect(readWhole(filePath)).toBe(false)
  })

  it("matches the whole-file read of a transcript small enough to read whole", async () => {
    const text = [
      copilot("session.start", { sessionId: "copilot-small", context: { cwd: "/code/copilot" } }, 0),
      copilot("user.message", { content: "small prompt" }, 1),
    ].join("\n") + "\n"
    const filePath = await writeTranscript(text)
    const lines = wholeFileLines(text)
    expect(await getSessionMeta(filePath)).toEqual({ ...extractCopilotMetadataFromLines(lines), ...listFields, lineCount: lines.length })
  })
})

// ── Compressed rollouts ───────────────────────────────────────────────────────

/** A rollout past the archive's kept end, whose last call is still running so its status is not idle. */
function bigCodexRollout(): string {
  const lines = [
    codex("session_meta", { id: "codex-big", cli_version: "0.170.0", cwd: "/code/big" }, 0),
    codex("turn_context", { model: "gpt-5.5", cwd: "/code/big" }, 1),
    ...codexPrompt("a big job", 2),
  ]
  for (let call = 0; call < 1600; call++) {
    lines.push(
      codex("response_item", { type: "function_call", call_id: `call-${call}`, name: "shell", arguments: "{\"command\":[\"ls\"]}" }, 3),
      codex("response_item", { type: "function_call_output", call_id: `call-${call}`, output: `${call} ${"résultat ".repeat(400)}` }, 3),
    )
  }
  lines.push(codex("response_item", { type: "function_call", call_id: "call-last", name: "shell", arguments: "{\"command\":[\"make\"]}" }, 4))
  return lines.join("\n") + "\n"
}

describe("a compressed rollout", () => {
  it("is listed without being inflated whole, its size read from its frame header", async () => {
    const text = longCodexRollout()
    const filePath = await writeTranscript(text, "rollout-listed.jsonl.zst")
    const lines = wholeFileLines(text)

    await expect(statTranscript(filePath)).resolves.toMatchObject({ size: Buffer.byteLength(text) })
    expect(createZstdDecompress).not.toHaveBeenCalled()
    // A cold list row reads its metadata and its status together.
    const [meta, status] = await Promise.all([getSessionMeta(filePath), getSessionStatus(filePath)])
    expect(meta).toEqual({ ...extractCodexMetadataFromLines(lines), ...listFields, lineCount: lines.length })
    expect(status).toEqual(await getSessionStatus(await writeTranscript(text)))
    expect(zstdDecompress).not.toHaveBeenCalled()
    // Streamed passes only: the metadata, and the kept end the head and the status each read.
    expect(vi.mocked(createZstdDecompress).mock.calls.length).toBeLessThanOrEqual(3)
  })

  it("counts the size of an archive whose frame leaves it out", async () => {
    const text = longCodexRollout()
    const filePath = join(dir, "rollout-streamed.jsonl.zst")
    await pipeline(Readable.from([Buffer.from(text)]), realZstdCompress(), createWriteStream(filePath))
    await expect(statTranscript(filePath)).resolves.toMatchObject({ size: Buffer.byteLength(text) })
  })

  it("pages and reports status from bounded reads, where inflating it whole is refused", async () => {
    zstd.cap = 4096
    const text = bigCodexRollout()
    const bytes = Buffer.from(text)
    const filePath = await writeTranscript(text, "rollout-big.jsonl.zst")
    const plainStatus = await getSessionStatus(await writeTranscript(text))
    expect(plainStatus.status).not.toBe("idle")

    expect(await getSessionStatus(filePath)).toEqual(plainStatus)
    const handle = await openTranscript(filePath)
    try {
      await expect(handle.stat()).resolves.toMatchObject({ size: bytes.length })
      // The end, a range across where the kept end starts, the middle, then back to the start.
      const tailStart = bytes.length - 4 * 1024 * 1024
      for (const [position, length] of [[bytes.length - 5000, 5000], [tailStart - 100, 200], [1000, 2000], [Math.floor(bytes.length / 2), 70_000], [0, 100]]) {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, position)
        expect(buffer.subarray(0, bytesRead)).toEqual(bytes.subarray(position, position + length))
      }
    } finally {
      await handle.close()
    }
    expect(zstdDecompress).not.toHaveBeenCalled()
  })
})

describe("reading an archive from its start", () => {
  async function undeclaredFrame(text: string): Promise<Buffer> {
    const compressor = realZstdCompress()
    const chunks: Buffer[] = []
    compressor.on("data", (chunk: Buffer) => chunks.push(chunk))
    const done = new Promise((resolve) => compressor.on("end", resolve))
    compressor.end(Buffer.from(text))
    await done
    return Buffer.concat(chunks)
  }

  it("reads a head from the first frame alone, never finding or counting the frames after it", async () => {
    const first = `${Array.from({ length: 800 }, (_, index) => JSON.stringify({ n: index, pad: "p".repeat(40) })).join("\n")}\n`
    const filePath = join(dir, "rollout-prefix.jsonl.zst")
    const later = await undeclaredFrame(`${"q".repeat(4 * 1024 * 1024)}\n`)
    await writeFile(filePath, Buffer.concat([zstdCompressSync(Buffer.from(first)), later, Buffer.from("not a frame")]))
    vi.mocked(createZstdDecompress).mockClear()

    const head = first.slice(0, 32 * 1024)
    expect(await readHeadLines(filePath, 32 * 1024)).toEqual(head.slice(0, head.lastIndexOf("\n")).split("\n"))
    expect(createZstdDecompress).toHaveBeenCalledTimes(1)
    // Only a reader that needs the whole size walks every frame.
    await expect(statTranscript(filePath)).rejects.toThrow("Not a zstd archive")
  })

  it("reads forward through an archive's end in one pass, keeping that end on the way", async () => {
    const text = `${Array.from({ length: 120_000 }, (_, index) => JSON.stringify({ n: index, text: "x".repeat(90) })).join("\n")}\n`
    const bytes = Buffer.from(text)
    const filePath = await writeTranscript(text, "rollout-forward.jsonl.zst")
    const step = 4 * 1024 * 1024
    expect(bytes.length).toBeGreaterThan(2 * step)
    vi.mocked(createZstdDecompress).mockClear()

    const handle = await openTranscript(filePath)
    try {
      for (let at = 0; at < bytes.length; at += step) {
        expect((await readFully(handle, at, step)).equals(bytes.subarray(at, at + step))).toBe(true)
      }
    } finally {
      await handle.close()
    }
    expect(createZstdDecompress).toHaveBeenCalledTimes(1)
    const again = await openTranscript(filePath)
    try {
      expect((await readFully(again, bytes.length - 100, 100)).equals(bytes.subarray(-100))).toBe(true)
    } finally {
      await again.close()
    }
    expect(createZstdDecompress).toHaveBeenCalledTimes(1)
  })
})

describe("a rollout holding a record too long to hold", () => {
  it("counts that record among its lines and reads on past it", async () => {
    const filePath = join(dir, "rollout-oversized.jsonl")
    const out = createWriteStream(filePath)
    const write = (text: string) => new Promise<void>((resolve, reject) => out.write(text, (error) => (error ? reject(error) : resolve())))
    await write(`${codex("session_meta", { id: "codex-oversized", cli_version: "0.170.0", cwd: "/code/oversized" }, 0)}\n`)
    const output = codex("response_item", { type: "function_call_output", call_id: "big", output: "" }, 1)
    const cut = output.indexOf('"output":"') + '"output":"'.length
    await write(output.slice(0, cut))
    const megabyte = "x".repeat(1024 * 1024)
    for (let written = 0; written < 129; written++) await write(megabyte)
    await write(`${output.slice(cut)}\n`)
    await write(`${codex("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "after the long output" }] }, 2)}\n`)
    await new Promise<void>((resolve) => out.end(resolve))

    const meta = await getSessionMeta(filePath)
    expect(meta).toMatchObject({ sessionId: "codex-oversized", lineCount: 3, lastUserMessage: "after the long output", turnCount: 1 })
  })
})

describe("a rollout whose first record is longer than the head", () => {
  it.each([
    ["plain", "rollout-header.jsonl"],
    ["compressed", "rollout-header.jsonl.zst"],
  ])("is still read as Codex when %s", async (_label, name) => {
    const header = codex("session_meta", { id: "codex-long-header", cli_version: "0.170.0", cwd: "/code/long", base_instructions: { text: "i".repeat(40 * 1024) } }, 0)
    const text = `${header}\n${longCodexRollout()}`
    const filePath = await writeTranscript(text, name)
    const lines = wholeFileLines(text)

    const meta = await getSessionMeta(filePath)
    expect(meta).toEqual({ ...extractCodexMetadataFromLines(lines), ...listFields, lineCount: lines.length })
    expect(meta).toMatchObject({ sessionId: "codex-long-header", turnCount: CODEX_TURNS })
  })
})

describe("searching a long transcript", () => {
  it("finds a prompt past the first chunk without reading the file whole", async () => {
    const filePath = await writeTranscript(longCodexRollout())
    await expect(searchSessionMessages(filePath, "PROMPT 290")).resolves.toBe("prompt 290: fix the build")
    await expect(searchSessionMessages(filePath, "日本語")).resolves.toContain("Ünïcödé prompt 0")
    await expect(searchSessionMessages(filePath, "nowhere to be found")).resolves.toBeNull()
    expect(readWhole(filePath)).toBe(false)
  })
})
