// @vitest-environment node
/**
 * Tests for /api/watch/:dirName/:fileName stream-bus forwarding.
 *
 * Uses the REAL streamBus (pure in-memory) with mocked fs helpers, and
 * verifies the SSE route: snapshot on connect, delta forwarding, cleanup
 * on disconnect, and Codex rollout-id routing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { mockStat, mockOpen, mockWatch, mockTurnActive, mockAgentsRunning } = vi.hoisted(() => ({
  mockStat: vi.fn(),
  mockOpen: vi.fn(),
  mockWatch: vi.fn(),
  mockTurnActive: vi.fn(),
  mockAgentsRunning: vi.fn(async (_dirName: string, _sessionId: string) => false),
}))

vi.mock("../../helpers", () => ({
  stat: mockStat,
  open: mockOpen,
  watch: mockWatch,
  resolve: (p: string) => p,
}))

// Plain transcripts read straight through the mocked fs helpers.
vi.mock("../../agents/transcriptFile", () => ({
  isCompressedTranscript: (filePath: string) => filePath.endsWith(".zst"),
  uncompressedTranscriptName: (fileName: string) => fileName.replace(/\.zst$/, ""),
  statTranscript: (filePath: string) => mockStat(filePath),
  openTranscript: (filePath: string) => mockOpen(filePath, "r"),
}))

vi.mock("../../sessionPaths", () => ({
  resolveSessionFilePath: vi.fn(
    async (dirName: string, fileName: string) => `/tmp/projects/${dirName}/${fileName}`,
  ),
}))

// The fixture resolves every path into the project of the dirName that asked.
vi.mock("../../agents", async () => {
  const { agentKindForDirName } = await vi.importActual<
    typeof import("../../../shared/session/agent-descriptors")
  >("../../../shared/session/agent-descriptors")
  return {
    storeForPath: (filePath: string) => ({
      kind: agentKindForDirName(filePath.replace("/tmp/projects/", "").split("/")[0]),
    }),
  }
})

vi.mock("../../agents/agentsRunning", () => ({ sessionAgentsRunning: mockAgentsRunning }))

vi.mock("../../agents/runtimes", () => ({
  runtimeForDirName: () => ({
    activity: (sessionId: string) => ({ live: false, running: mockTurnActive(sessionId) }),
  }),
}))

import { __resetEditionForTest, installEdition, PERSONAL_EDITION, type EditionSessionAccess } from "../../edition"
import { registerFileWatchRoutes } from "../../routes/files-watch"
import { resolveSessionFilePath } from "../../sessionPaths"
import { publish, clear, publishRateLimit, publishSessionConfig, publishSignInEnd, _resetForTests } from "../../lib/streamBus"
import { setDataRoot } from "../../config"
import { decodeRef } from "../../agents/resultRefs"
import { readElided } from "../../../shared/session/resultProjection"
import type { UseFn, Middleware } from "../../helpers"

function getHandler(path: string): Middleware {
  let captured: Middleware | undefined
  const use: UseFn = (p: string, handler: Middleware) => {
    if (p === path) captured = handler
  }
  registerFileWatchRoutes(use)
  if (!captured) throw new Error(`No handler for ${path}`)
  return captured
}

function makeReqRes(urlPath: string) {
  const closeHandlers: (() => void)[] = []
  const req = {
    method: "GET",
    url: urlPath,
    on: vi.fn((event: string, handler: () => void) => {
      if (event === "close") closeHandlers.push(handler)
      return req
    }),
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  }
  const frames: string[] = []
  const res = {
    statusCode: 200,
    destroyed: false,
    writableEnded: false,
    writeHead: vi.fn(),
    setHeader: vi.fn(),
    write: vi.fn((chunk: string) => {
      frames.push(chunk)
      return true
    }),
    end: vi.fn(),
  }
  const next = vi.fn()
  const closeConnection = () => closeHandlers.forEach((h) => h())
  return { req, res, next, frames, closeConnection }
}

function parseFrames(frames: string[]): Array<Record<string, unknown>> {
  return frames
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice("data: ".length)))
}

async function connect(urlPath: string) {
  const handler = getHandler("/api/watch/")
  const harness = makeReqRes(urlPath)
  await handler(harness.req as never, harness.res as never, harness.next)
  // allow the async handler body (stat init) to settle
  await new Promise((r) => setTimeout(r, 10))
  return harness
}

const SESSION = "11111111-2222-3333-4444-555555555555"
const OTHER_SESSION = "66666666-7777-4888-9999-000000000000"
// Mirrors the allowlist in agents/taskOutput.ts: Windows has no /tmp, so task
// output lives under %TEMP% there.
const TASK_OUTPUT_PROJECT = join(
  process.platform === "win32" ? tmpdir() : "/tmp",
  "claude-cogpit-test",
  "-work-project",
)

/** The task-output stream URL for `fileName` in `owner`'s task directory, naming the session `named` if given. */
function taskOutputUrl(fileName: string, { owner = SESSION, named }: { owner?: string; named?: string } = {}): string {
  const path = join(TASK_OUTPUT_PROJECT, owner, "tasks", fileName)
  return `/?path=${encodeURIComponent(path)}${named ? `&sessionId=${named}` : ""}`
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetForTests()
  mockStat.mockResolvedValue({ size: 0, mtimeMs: Date.now() })
  mockOpen.mockResolvedValue({
    read: vi.fn().mockResolvedValue({ bytesRead: 0 }),
    close: vi.fn().mockResolvedValue(undefined),
  })
  mockWatch.mockReturnValue({ on: vi.fn(), close: vi.fn() })
  mockTurnActive.mockReturnValue(false)
  mockAgentsRunning.mockResolvedValue(false)
})

afterEach(() => {
  _resetForTests()
  vi.useRealTimers()
})

describe("/api/watch stream-bus forwarding", () => {
  it("sends a stream_snapshot on connect when a stream is mid-flight", async () => {
    publish(SESSION, { type: "message_start", message: { id: "msg_1" } }, null)
    publish(SESSION, { type: "content_block_start", index: 0, content_block: { type: "text" } }, null)
    publish(SESSION, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, null)

    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    const events = parseFrames(frames)
    const snapshot = events.find((e) => e.type === "stream_snapshot") as
      | { messages: Array<{ messageId: string; blocks: Array<{ text: string }> }> }
      | undefined

    expect(snapshot).toBeDefined()
    expect(snapshot!.messages[0].messageId).toBe("msg_1")
    expect(snapshot!.messages[0].blocks[0].text).toBe("partial")
    closeConnection()
  })

  it("forwards stream_delta and stream_clear events while connected", async () => {
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)

    publish(SESSION, { type: "message_start", message: { id: "msg_2" } }, null)
    publish(SESSION, { type: "content_block_start", index: 0, content_block: { type: "text" } }, null)
    publish(SESSION, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "live!" } }, null)
    await new Promise((r) => setTimeout(r, 100)) // let the bus flush
    clear(SESSION)

    const events = parseFrames(frames)
    const deltas = events.filter((e) => e.type === "stream_delta")
    expect(deltas.length).toBeGreaterThan(0)
    const all = deltas.flatMap((d) => d.events as Array<{ delta: string }>)
    expect(all.some((d) => d.delta === "live!")).toBe(true)
    expect(events.some((e) => e.type === "stream_clear")).toBe(true)
    closeConnection()
  })

  /**
   * The block is raised at the moment the turn is refused, which is usually
   * before anyone is watching — reopening the session has to surface it, or the
   * timeline just stops with no stated reason.
   */
  it("replays a standing rate-limit block to a client that connects after it", async () => {
    const block = { limit: "five_hour", resetsAt: 1_760_000_000, lowPriority: true }
    publishRateLimit(SESSION, block)

    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    expect(parseFrames(frames)).toContainEqual({ type: "rate_limit", block })
    closeConnection()
  })

  it("forwards a block raised and lifted while connected", async () => {
    const block = { limit: "five_hour", resetsAt: 1_760_000_000, lowPriority: true }
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)

    publishRateLimit(SESSION, block)
    publishRateLimit(SESSION, null)

    const events = parseFrames(frames)
    expect(events).toContainEqual({ type: "rate_limit", block })
    expect(events).toContainEqual({ type: "rate_limit", block: null })
    closeConnection()
  })

  it("asks viewers to read the config again with the named session-config frame", async () => {
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    publishSessionConfig(SESSION)
    expect(frames).toContainEqual(`event: session-config\ndata: ${JSON.stringify({ sessionId: SESSION })}\n\n`)
    expect(parseFrames(frames).some((e) => e.type === "session_config")).toBe(false)
    closeConnection()
  })

  it("forwards when the sign-in ends", async () => {
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    publishSignInEnd(SESSION, "2026-12-11T00:25:04.187Z")
    expect(parseFrames(frames)).toContainEqual({ type: "sign_in_end", endsAt: "2026-12-11T00:25:04.187Z" })
    closeConnection()
  })

  it("says nothing about rate limits for a session that was never blocked", async () => {
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    expect(parseFrames(frames).some((e) => e.type === "rate_limit")).toBe(false)
    closeConnection()
  })

  it("stops forwarding after the client disconnects", async () => {
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl`)
    closeConnection()
    const countAtClose = frames.length

    publish(SESSION, { type: "message_start", message: { id: "msg_3" } }, null)
    publish(SESSION, { type: "content_block_start", index: 0, content_block: { type: "text" } }, null)
    await new Promise((r) => setTimeout(r, 100))

    expect(frames.length).toBe(countAtClose)
  })

  it("subscribes codex rollout files using their trailing thread UUID", async () => {
    publish(SESSION, { type: "message_start", message: { id: "msg_4" } }, null)
    publish(SESSION, { type: "content_block_start", index: 0, content_block: { type: "text" } }, null)
    publish(SESSION, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "codex live" } }, null)

    const rollout = `2026/08/14/rollout-2026-08-14T10-00-00-${SESSION}.jsonl`
    const { frames, closeConnection } = await connect(`/codex__proj/${encodeURIComponent(rollout)}`)
    const events = parseFrames(frames)
    const snapshot = events.find((e) => e.type === "stream_snapshot") as
      | { messages: Array<{ blocks: Array<{ text: string }> }> }
      | undefined
    expect(snapshot?.messages[0].blocks[0].text).toBe("codex live")
    closeConnection()
  })

  it.each([
    ["another session", OTHER_SESSION],
    ["this session", SESSION],
  ])("streams nothing for a transcript filed under this session, named after %s", async (_name, spelled) => {
    publishRateLimit(spelled, { limit: "five_hour", resetsAt: 1_760_000_000, lowPriority: true })
    publish(spelled, { type: "message_start", message: { id: "msg_5" } }, null)

    const planted = `${SESSION}/workflows/${spelled}.jsonl`
    const { frames, closeConnection } = await connect(`/proj-a/${encodeURIComponent(planted)}`)
    publish(spelled, { type: "content_block_start", index: 0, content_block: { type: "text" } }, null)
    await new Promise((r) => setTimeout(r, 100))

    expect(parseFrames(frames).map((event) => event.type)).toEqual(["init"])
    closeConnection()
  })

  it.each([
    ["Claude", `/proj-a/${SESSION}.jsonl`],
    ["Copilot", `/copilot__proj/${encodeURIComponent(`${SESSION}/events.jsonl`)}`],
  ])("keeps an active %s turn live across quiet transcript periods", async (_agent, path) => {
    vi.useFakeTimers()
    mockTurnActive.mockReturnValue(true)
    const handler = getHandler("/api/watch/")
    const harness = makeReqRes(path)

    await handler(harness.req as never, harness.res as never, harness.next)
    await Promise.resolve()
    expect(parseFrames(harness.frames)).toContainEqual({ type: "runtime_activity" })

    const activityCount = () => parseFrames(harness.frames)
      .filter((event) => event.type === "runtime_activity").length
    const initialCount = activityCount()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(activityCount()).toBeGreaterThan(initialCount)

    harness.closeConnection()
  })

  it("lets an idle Claude session's stream go quiet instead of claiming a turn runs", async () => {
    vi.useFakeTimers()
    mockTurnActive.mockReturnValue(false)
    const handler = getHandler("/api/watch/")
    const harness = makeReqRes(`/proj-a/${SESSION}.jsonl`)

    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(parseFrames(harness.frames).some((event) => event.type === "runtime_activity")).toBe(false)

    harness.closeConnection()
  })

  it("keeps a session live while its agents run, then lets it lapse", async () => {
    vi.useFakeTimers()
    mockAgentsRunning.mockResolvedValue(true)
    const handler = getHandler("/api/watch/")
    const harness = makeReqRes(`/proj-a/${SESSION}.jsonl`)
    const announcements = () => parseFrames(harness.frames)
      .filter((event) => event.type === "subagent_activity").length

    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.advanceTimersByTimeAsync(0)
    expect(mockAgentsRunning).toHaveBeenCalledWith("proj-a", SESSION)
    expect(announcements()).toBe(1)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(announcements()).toBe(2)

    mockAgentsRunning.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(announcements()).toBe(2)

    harness.closeConnection()
  })

  it("says nothing about agents for a session that has none running", async () => {
    vi.useFakeTimers()
    const handler = getHandler("/api/watch/")
    const harness = makeReqRes(`/proj-a/${SESSION}.jsonl`)

    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(parseFrames(harness.frames).some((event) => event.type === "subagent_activity")).toBe(false)

    harness.closeConnection()
  })

  it("replays lines written after the client snapshot offset", async () => {
    const line = '{"n":1}\n'
    mockStat.mockResolvedValue({ size: Buffer.byteLength(line), mtimeMs: Date.now() })
    mockOpen.mockResolvedValue({
      read: vi.fn(async (buffer: Buffer) => {
        buffer.write(line)
        return { bytesRead: Buffer.byteLength(line) }
      }),
      close: vi.fn().mockResolvedValue(undefined),
    })

    const { frames, closeConnection } = await connect(`/codex__proj/${SESSION}.jsonl?offset=0`)
    const events = parseFrames(frames)
    expect(events).toContainEqual({ type: "lines", lines: [line.trimEnd()] })
    closeConnection()
  })

  it("follows a compressed rollout into the plain file resuming it writes", async () => {
    const old = '{"n":1}\n'
    const added = '{"n":2}\n'
    const plain = `/tmp/projects/codex__proj/${SESSION}.jsonl`
    const resolvePath = vi.mocked(resolveSessionFilePath)
    const resolveDefault = resolvePath.getMockImplementation()
    resolvePath.mockResolvedValue(`${plain}.zst`)
    let materialized = false
    mockStat.mockImplementation(async (path: string) => {
      if (path.endsWith(".zst") && materialized) throw Object.assign(new Error("gone"), { code: "ENOENT" })
      if (path === plain && !materialized) throw Object.assign(new Error("missing"), { code: "ENOENT" })
      return { size: Buffer.byteLength(materialized ? old + added : old), mtimeMs: Date.now() }
    })
    mockOpen.mockImplementation(async (path: string) => ({
      read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
        const source = Buffer.from(path === plain ? old + added : old)
        return { bytesRead: source.copy(buffer, offset, position, position + length) }
      }),
      close: vi.fn().mockResolvedValue(undefined),
    }))

    try {
      const { frames, closeConnection } = await connect(`/codex__proj/${SESSION}.jsonl?offset=${Buffer.byteLength(old)}`)
      materialized = true
      await vi.waitFor(() => {
        expect(parseFrames(frames)).toContainEqual({ type: "lines", lines: [added.trimEnd()] })
      }, { timeout: 3000 })
      expect(mockWatch).toHaveBeenLastCalledWith(plain, expect.any(Function))
      closeConnection()
    } finally {
      resolvePath.mockImplementation(resolveDefault!)
    }
  })

  it("leaves out Claude's api-request records but reports their bytes", async () => {
    const noise = '{"type":"api-request-blob","hash":"h","message":{"role":"user","content":"é"}}'
    const real = '{"type":"user","message":{"role":"user","content":"hi"}}'
    const text = `${noise}\n${real}\n${noise}\n`
    mockStat.mockResolvedValue({ size: Buffer.byteLength(text), mtimeMs: Date.now() })
    mockOpen.mockResolvedValue({
      read: vi.fn(async (buffer: Buffer) => ({ bytesRead: buffer.write(text) })),
      close: vi.fn().mockResolvedValue(undefined),
    })

    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=0`)
    const events = parseFrames(frames)
    expect(events).toContainEqual({
      type: "lines",
      lines: [real],
      skippedBytes: 2 * (Buffer.byteLength(noise) + 1),
    })
    closeConnection()
  })

  it("sends projected lines with every native byte they cover, and references at each line's native offset", async () => {
    setDataRoot(mkdtempSync(join(tmpdir(), "cogpit-watch-projection-")))
    const before = '{"type":"user","message":{"role":"user","content":"start"}}\n'
    const heavy = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "é".repeat(40_000) }] } })
    const noise = '{"type":"api-request-blob","hash":"h"}'
    const after = '{"type":"user","message":{"role":"user","content":"next"}}'
    const text = `${before}${heavy}\n\n${noise}\n${after}\n`
    mockStat.mockResolvedValue({ size: Buffer.byteLength(text), mtimeMs: Date.now() })
    mockOpen.mockResolvedValue({
      read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => ({ bytesRead: Buffer.from(text).copy(buffer, offset, position, position + length) })),
      close: vi.fn().mockResolvedValue(undefined),
    })

    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${Buffer.byteLength(before)}&projection=results-v1`)
    const events = parseFrames(frames).filter((event) => event.type === "lines")
    expect(events).toHaveLength(1)
    const [projected, next] = events[0]!.lines as string[]
    expect(next).toBe(after)
    expect(events[0]!.bytes).toBe(Buffer.byteLength(text) - Buffer.byteLength(before) - 1)
    const elided = readElided(JSON.parse(projected!).message.content[0].content)!
    expect(decodeRef(elided.stub.ref)).toMatchObject({ offset: Buffer.byteLength(before), length: Buffer.byteLength(heavy) })
    expect(Buffer.byteLength(projected!)).toBeLessThan(Buffer.byteLength(heavy) / 10)
    closeConnection()
  })

  it("keeps the original end-of-file baseline when no offset is supplied", async () => {
    const line = '{"existing":true}\n'
    mockStat.mockResolvedValue({ size: Buffer.byteLength(line), mtimeMs: Date.now() })

    const { frames, closeConnection } = await connect(`/codex__proj/${SESSION}.jsonl`)
    const events = parseFrames(frames)

    expect(events).toContainEqual({
      type: "init",
      offset: Buffer.byteLength(line),
      recentlyActive: true,
    })
    expect(mockOpen).not.toHaveBeenCalled()
    closeConnection()
  })

  it("bounds replay reads and preserves UTF-8 split across chunks", async () => {
    const chunkBytes = 256 * 1024
    const line = `${"a".repeat(chunkBytes - 1)}🙂`
    const source = Buffer.from(`${line}\n`)
    const readSizes: number[] = []
    mockStat.mockResolvedValue({ size: source.length, mtimeMs: Date.now() })
    mockOpen.mockImplementation(async () => ({
      read: vi.fn(
        async (buffer: Buffer, _bufferOffset: number, length: number, position: number) => {
          readSizes.push(buffer.length)
          const bytesRead = source.copy(buffer, 0, position, position + length)
          return { bytesRead }
        },
      ),
      close: vi.fn().mockResolvedValue(undefined),
    }))

    const { frames, closeConnection } = await connect(
      `/codex__proj/${SESSION}.jsonl?offset=0`,
    )
    await vi.waitFor(() => {
      const replayedLines = parseFrames(frames)
        .filter((event) => event.type === "lines")
        .flatMap((event) => event.lines as string[])
      expect(replayedLines).toEqual([line])
    })

    expect(readSizes.length).toBeGreaterThan(1)
    expect(Math.max(...readSizes)).toBeLessThanOrEqual(chunkBytes)
    closeConnection()
  })
})

/** A transcript whose bytes a test changes between flushes; `poke` fires the file watcher. */
function liveFile(initial: string) {
  let content = Buffer.from(initial)
  mockStat.mockImplementation(async () => ({ size: content.length, mtimeMs: Date.now() }))
  mockOpen.mockImplementation(async () => ({
    read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => (
      { bytesRead: content.copy(buffer, offset, position, position + length) }
    )),
    close: vi.fn().mockResolvedValue(undefined),
  }))
  return {
    get size() { return content.length },
    write(text: string) { content = Buffer.concat([content, Buffer.from(text)]) },
    truncate(size: number) { content = content.subarray(0, size) },
    async poke() {
      const onChange = mockWatch.mock.calls.at(-1)![1] as () => void
      onChange()
      await new Promise((r) => setTimeout(r, 200))
    },
  }
}

const bytes = (text: string) => Buffer.byteLength(text)

describe("/api/watch stream v2", () => {
  const a = '{"type":"user","n":1}'
  const b = '{"type":"user","n":2}'
  const c = '{"type":"user","n":3}'
  const lineEvents = (frames: string[]) => parseFrames(frames).filter((event) => event.type === "lines")

  it("states each event's native byte range, blank lines included", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size}&stream=2`)
    expect(parseFrames(frames)).toContainEqual({ type: "init", offset: file.size, size: file.size, recentlyActive: true })
    const start = file.size
    file.write(`\n${b}\n\n${c}\n`)
    await file.poke()
    expect(lineEvents(frames)).toEqual([{ type: "lines", lines: [b, c], start, end: file.size }])
    closeConnection()
  })

  it("counts a complete line's newline before it is written, and skips it when it arrives", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size}&stream=2`)
    const start = file.size
    file.write(b)
    await file.poke()
    await file.poke()
    expect(lineEvents(frames)).toEqual([{ type: "lines", lines: [b], start, end: file.size + 1 }])
    file.write(`\n${c}\n`)
    await file.poke()
    expect(lineEvents(frames)[1]).toEqual({ type: "lines", lines: [c], start: start + bytes(b) + 1, end: file.size })
    closeConnection()
  })

  it("resets when a line sent before its newline turns out to go on (review #8)", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, res, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size}&stream=2`)
    file.write(b)
    await file.poke()
    await file.poke()
    expect(lineEvents(frames)).toHaveLength(1)
    file.write(`${c}\n`)
    await file.poke()
    expect(parseFrames(frames).at(-1)).toEqual({ type: "reset", reason: "diverged" })
    expect(lineEvents(frames)).toHaveLength(1)
    expect(res.end).toHaveBeenCalledOnce()
    closeConnection()
  })

  it("resets a client that resumes inside a line, as after a diverged reset (review 2 #3)", async () => {
    liveFile(`${a}\n${b}\n`)
    const { frames, res, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${bytes(`${a}\n`) + 3}&stream=2`)
    expect(parseFrames(frames)).toEqual([{ type: "reset", reason: "diverged" }])
    expect(res.end).toHaveBeenCalledOnce()
    closeConnection()
  })

  it("resumes a client on a line boundary without a reset", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size}&stream=2`)
    file.write(`${b}\n`)
    await file.poke()
    expect(parseFrames(frames).map(({ type }) => type)).toEqual(["init", "lines"])
    closeConnection()
  })

  it("resumes a client one byte past the end, whose line's newline is still owed", async () => {
    const file = liveFile(`${a}\n${b}`)
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size + 1}&stream=2`)
    expect(parseFrames(frames).find((event) => event.type === "reset")).toBeUndefined()
    file.write(`\n${c}\n`)
    await file.poke()
    expect(lineEvents(frames)).toEqual([{ type: "lines", lines: [c], start: bytes(`${a}\n${b}\n`), end: file.size }])
    closeConnection()
  })

  it("resets a client whose offset is past the end of a shorter file, and ends the stream", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, res, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size + 50}&stream=2`)
    expect(parseFrames(frames)).toEqual([{ type: "reset", reason: "truncated" }])
    expect(res.end).toHaveBeenCalledOnce()
    closeConnection()
  })

  it("resets when the file shrinks below what was streamed", async () => {
    const file = liveFile(`${a}\n${b}\n`)
    const { frames, res, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size}&stream=2`)
    file.truncate(bytes(`${a}\n`))
    await file.poke()
    expect(res.end).toHaveBeenCalledOnce()
    file.write(`${c}\n`)
    await file.poke()
    const events = parseFrames(frames)
    expect(events.at(-1)).toEqual({ type: "reset", reason: "truncated" })
    expect(lineEvents(frames)).toEqual([])
    closeConnection()
  })

  it("resets a client too far behind to catch up line by line", async () => {
    const file = liveFile(`${"x".repeat(3 * 1024 * 1024)}\n`)
    const { frames, res, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=0&stream=2`)
    expect(parseFrames(frames)).toEqual([{ type: "reset", reason: "gap" }])
    expect(res.end).toHaveBeenCalledOnce()
    expect(file.size).toBeGreaterThan(0)
    closeConnection()
  })

  it("leaves a v1 client's events as they were, a clamped offset and an early line included", async () => {
    const file = liveFile(`${a}\n`)
    const { frames, closeConnection } = await connect(`/proj-a/${SESSION}.jsonl?offset=${file.size + 50}&projection=results-v1`)
    expect(parseFrames(frames)).toContainEqual({ type: "init", offset: file.size, recentlyActive: true })
    file.write(b)
    await file.poke()
    await file.poke()
    file.write(`\n${c}\n`)
    await file.poke()
    expect(lineEvents(frames)).toEqual([
      { type: "lines", lines: [b], bytes: bytes(b) + 1 },
      { type: "lines", lines: [c], bytes: bytes(c) + 1 },
    ])
    closeConnection()
  })
})

describe("/api/task-output streaming", () => {
  afterEach(() => {
    __resetEditionForTest()
  })

  /** An edition that allows every stream and shows `everything` as asked, remembering the sessions it checked. */
  function useEditionShowing(everything: boolean) {
    const authorizeSession = vi.fn<EditionSessionAccess["authorizeSession"]>(async (_req, _res, ref) =>
      ({ sessionId: "sessionId" in ref ? ref.sessionId : "", filePath: null, isRootTranscript: true }))
    const visibilityFor = () => Object.assign(async () => "hidden" as const, { everything, nothing: false })
    installEdition({ ...PERSONAL_EDITION, edition: "team", access: { ...PERSONAL_EDITION.access, authorizeSession, visibilityFor } })
    return authorizeSession
  }

  it("starts a tail-limited reader at the last bytes it keeps, on a character boundary", async () => {
    const output = `${"a".repeat(1000)}é${"b".repeat(99)}`
    mockStat.mockResolvedValue({ size: Buffer.byteLength(output), mtimeMs: Date.now() })
    mockOpen.mockResolvedValue({
      read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => ({ bytesRead: Buffer.from(output).copy(buffer, offset, position, position + length) })),
      close: vi.fn().mockResolvedValue(undefined),
    })
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(`${taskOutputUrl("task.output")}&tail=100`)
    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.waitFor(() => expect(parseFrames(harness.frames).some((event) => event.type === "output")).toBe(true))
    const [first] = parseFrames(harness.frames).filter((event) => event.type === "output")
    // The 100-byte tail opens inside "é"; its continuation byte is skipped, never sent as a broken character.
    expect(first).toEqual({ type: "output", text: "b".repeat(99), omittedBytes: Buffer.byteLength(output) - 99 })
    harness.closeConnection()
  })

  it("requires the output's path", async () => {
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(`/?sessionId=${SESSION}`)

    await handler(harness.req as never, harness.res as never, harness.next)

    expect(harness.res.statusCode).toBe(400)
    expect(harness.res.writeHead).not.toHaveBeenCalled()
  })

  it("streams output as the session whose task directory holds it, unnamed by the caller", async () => {
    const authorizeSession = useEditionShowing(false)
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(taskOutputUrl("task.output", { owner: OTHER_SESSION }))

    await handler(harness.req as never, harness.res as never, harness.next)

    expect(authorizeSession).toHaveBeenCalledWith(harness.req, harness.res, { sessionId: OTHER_SESSION }, "view", undefined)
    expect(harness.res.writeHead).toHaveBeenCalledWith(200, expect.anything())
    harness.closeConnection()
  })

  it("streams output filed under no session only to a caller who sees every session", async () => {
    const handler = getHandler("/api/task-output")
    const path = join(TASK_OUTPUT_PROJECT, "tasks", "legacy.output")

    const shown = makeReqRes(`/?path=${encodeURIComponent(path)}`)
    await handler(shown.req as never, shown.res as never, shown.next)
    expect(shown.res.writeHead).toHaveBeenCalledWith(200, expect.anything())
    shown.closeConnection()

    const authorizeSession = useEditionShowing(false)
    const refused = makeReqRes(`/?path=${encodeURIComponent(path)}`)
    await handler(refused.req as never, refused.res as never, refused.next)
    expect(refused.res.statusCode).toBe(403)
    expect(refused.res.writeHead).not.toHaveBeenCalled()
    expect(authorizeSession).not.toHaveBeenCalled()
  })

  it("refuses a path outside a claude-* temp tree", async () => {
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(`/?path=${encodeURIComponent(join(tmpdir(), "elsewhere", "task.output"))}`)

    await handler(harness.req as never, harness.res as never, harness.next)

    expect(harness.res.statusCode).toBe(403)
    expect(harness.res.writeHead).not.toHaveBeenCalled()
    expect(mockWatch).not.toHaveBeenCalled()
  })

  it("refuses output that belongs to a session other than the one named", async () => {
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(taskOutputUrl("task.output", { owner: OTHER_SESSION, named: SESSION }))

    await handler(harness.req as never, harness.res as never, harness.next)

    expect(harness.res.statusCode).toBe(403)
    expect(harness.res.writeHead).not.toHaveBeenCalled()
    expect(mockWatch).not.toHaveBeenCalled()
  })

  it("does not install stream resources after authorization destroys the response", async () => {
    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(taskOutputUrl("revoked.output"))
    harness.res.destroyed = true

    await handler(harness.req as never, harness.res as never, harness.next)

    expect(harness.res.writeHead).not.toHaveBeenCalled()
    expect(mockWatch).not.toHaveBeenCalled()
    expect(harness.res.write).not.toHaveBeenCalled()
  })

  it("serializes and bounds reads while delivering the complete output", async () => {
    const totalBytes = 300_000
    const readSizes: number[] = []
    mockStat.mockResolvedValue({ size: totalBytes, mtimeMs: Date.now() })
    mockOpen.mockImplementation(async () => ({
      read: vi.fn(async (buffer: Buffer) => {
        readSizes.push(buffer.length)
        buffer.fill("x")
        return { bytesRead: buffer.length }
      }),
      close: vi.fn().mockResolvedValue(undefined),
    }))

    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(taskOutputUrl("task.output"))
    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.waitFor(() => expect(readSizes.reduce((sum, size) => sum + size, 0)).toBe(totalBytes))

    expect(readSizes.length).toBeGreaterThan(1)
    expect(Math.max(...readSizes)).toBeLessThanOrEqual(256 * 1024)
    expect(parseFrames(harness.frames).filter((event) => event.type === "output")).toHaveLength(readSizes.length)
    harness.closeConnection()
  })

  it("preserves a UTF-8 character split across read chunks", async () => {
    const chunkBytes = 256 * 1024
    const source = Buffer.concat([
      Buffer.alloc(chunkBytes - 1, "a"),
      Buffer.from("🙂"),
      Buffer.from("z"),
    ])
    mockStat.mockResolvedValue({ size: source.length, mtimeMs: Date.now() })
    mockOpen.mockImplementation(async () => ({
      read: vi.fn(
        async (buffer: Buffer, _bufferOffset: number, length: number, position: number) => {
          const bytesRead = source.copy(buffer, 0, position, position + length)
          return { bytesRead }
        },
      ),
      close: vi.fn().mockResolvedValue(undefined),
    }))

    const handler = getHandler("/api/task-output")
    const harness = makeReqRes(taskOutputUrl("utf8.output"))
    await handler(harness.req as never, harness.res as never, harness.next)
    await vi.waitFor(() => {
      const text = parseFrames(harness.frames)
        .filter((event) => event.type === "output")
        .map((event) => event.text)
        .join("")
      expect(text).toBe(source.toString("utf8"))
    })
    harness.closeConnection()
  })
})
