// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, appendFileSync } from "node:fs"
import { zstdCompressSync } from "node:zlib"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resetMissionControlCache, summarizeSession } from "../../lib/missionControlSummary"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    stat: async (path: string) => {
      const stat = await actual.stat(path)
      return reads.skewIdentity ? { ...stat, dev: stat.dev + 1, ino: stat.ino + 1 } : stat
    },
  }
})

// The real transcript handles, logging each read by the handle that made it,
// with the largest single read, and able to hold one read until released.
const reads = vi.hoisted(() => ({
  largest: 0,
  log: [] as number[],
  hold: null as { reached: () => void; release: Promise<void>; from?: number } | null,
  closeFails: false,
  /** Fails the next read at this position, once. */
  failReadAt: null as number | null,
  /** The most any one read gives. */
  maxRead: Number.POSITIVE_INFINITY,
  /** Paths and handles report devices and inodes that never agree, as on Windows, and a handle a new pair each time. */
  skewIdentity: 0,
  /** Runs once, right after the next transcript is opened. */
  afterOpen: null as (() => void) | null,
}))
vi.mock("../../agents/transcriptFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/transcriptFile")>()
  let opened = 0
  return {
    ...actual,
    openTranscript: async (filePath: string) => {
      const handle = await actual.openTranscript(filePath)
      const afterOpen = reads.afterOpen
      reads.afterOpen = null
      afterOpen?.()
      const id = ++opened
      return {
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          reads.largest = Math.max(reads.largest, length)
          reads.log.push(id)
          const hold = reads.hold
          if (hold && position >= (hold.from ?? 0)) {
            reads.hold = null
            hold.reached()
            await hold.release
          }
          if (reads.failReadAt === position) {
            reads.failReadAt = null
            throw Object.assign(new Error("read failed"), { code: "EIO" })
          }
          return handle.read(buffer, offset, Math.min(length, reads.maxRead), position)
        },
        stat: async () => {
          const stat = await handle.stat()
          return reads.skewIdentity ? { ...stat, dev: stat.dev + 1000, ino: stat.ino + ++reads.skewIdentity } : stat
        },
        close: async () => {
          await handle.close()
          if (reads.closeFails) throw new Error("close failed")
        },
      }
    },
  }
})

let dir: string
let file: string

function assistant(
  content: unknown[],
  usage: Record<string, number> = {},
  timestamp = "2026-08-01T10:00:00.000Z",
): string {
  return JSON.stringify({
    type: "assistant",
    timestamp,
    message: {
      model: "claude-opus-5",
      content,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...usage,
      },
    },
  })
}

function userText(text: string, timestamp = "2026-08-01T10:00:00.000Z"): string {
  return JSON.stringify({
    type: "user",
    timestamp,
    message: { content: [{ type: "text", text }] },
  })
}

function toolResult(id: string, isError = false, timestamp = "2026-08-01T10:00:05.000Z"): string {
  return JSON.stringify({
    type: "user",
    timestamp,
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] },
  })
}

function copilotEvent(
  type: string,
  data: Record<string, unknown>,
  options: { timestamp?: string; agentId?: string } = {},
): string {
  return JSON.stringify({
    type,
    data,
    timestamp: options.timestamp ?? "2026-08-01T10:00:00.000Z",
    ...(options.agentId ? { agentId: options.agentId } : {}),
  })
}

/** One Codex rollout record. */
function codexRecord(
  type: string,
  payload: Record<string, unknown>,
  timestamp = "2026-08-01T10:00:00.000Z",
): string {
  return JSON.stringify({ type, timestamp, payload })
}

function write(lines: string[]): void {
  writeFileSync(file, lines.join("\n") + "\n")
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-summary-"))
  file = join(dir, "session.jsonl")
  resetMissionControlCache()
  reads.largest = 0
  reads.log = []
  reads.hold = null
  reads.closeFails = false
  reads.failReadAt = null
  reads.maxRead = Number.POSITIVE_INFINITY
  reads.skewIdentity = 0
  reads.afterOpen = null
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("summarizeSession", () => {
  it("returns null for a missing file", async () => {
    expect(await summarizeSession("s", join(dir, "nope.jsonl"))).toBeNull()
  })

  it("accumulates token totals without counting cache reads", async () => {
    // Every call re-reads the whole context, so summing cache reads reports
    // tens of millions for an ordinary session.
    write([
      assistant([{ type: "text", text: "one" }], { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 9_000 }),
      assistant([{ type: "text", text: "two" }], { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 9_000 }),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.tokens.total).toBe(42)
    expect(s!.tokens.cacheRead).toBe(18_000)
  })

  it("reads context pressure from the latest response, not the sum", async () => {
    write([
      assistant([{ type: "text", text: "a" }], { input_tokens: 5, cache_read_input_tokens: 100 }),
      assistant([{ type: "text", text: "b" }], { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 90 }),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.context!.used).toBe(600)
  })

  it("reports the newest unresolved tool call as the current tool", async () => {
    write([
      assistant([{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a.ts" } }]),
      toolResult("t1"),
      assistant([{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun test" } }]),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.currentTool).toEqual({ name: "Bash", summary: "bun test" })
  })

  it("clears the current tool once its result arrives", async () => {
    write([
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]),
      toolResult("t1"),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.currentTool).toBeNull()
  })

  it("tracks the tool trail and total call count", async () => {
    write([
      assistant([{ type: "tool_use", id: "1", name: "Read", input: {} }]),
      assistant([{ type: "tool_use", id: "2", name: "Grep", input: {} }]),
      assistant([{ type: "tool_use", id: "3", name: "Edit", input: {} }]),
      assistant([{ type: "tool_use", id: "4", name: "Bash", input: {} }]),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.toolTrail).toEqual(["Grep", "Edit", "Bash"])
    expect(s!.totalToolCalls).toBe(4)
  })

  it("counts real user turns but not the agent's own tool-result loop", async () => {
    write([
      userText("do the thing"),
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]),
      toolResult("t1"),
      userText("now do this"),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.turnCount).toBe(2)
  })

  it("computes per-file diffstat from Edit and Write calls", async () => {
    write([
      assistant([{
        type: "tool_use", id: "1", name: "Write",
        input: { file_path: "/x.ts", content: "a\nb\nc\n" },
      }]),
      assistant([{
        type: "tool_use", id: "2", name: "Edit",
        input: { file_path: "/y.ts", old_string: "one\ntwo", new_string: "one\nTWO\nthree" },
      }]),
    ])
    const s = await summarizeSession("s", file)
    const byPath = Object.fromEntries(s!.files.map((f) => [f.path, f]))
    expect(byPath["/x.ts"].additions).toBeGreaterThan(0)
    expect(byPath["/y.ts"].deletions).toBeGreaterThan(0)
    expect(s!.filesTotal.count).toBe(2)
  })

  it("reports net line counts however many times one hunk is re-edited", async () => {
    // Each edit chains onto the previous one, so the file went from "v0" to
    // "v70" — one line changed, not seventy.
    write(
      Array.from({ length: 70 }, (_, i) =>
        assistant([{
          type: "tool_use", id: `e${i}`, name: "Edit",
          input: { file_path: "/chain.ts", old_string: `v${i}`, new_string: `v${i + 1}` },
        }]),
      ),
    )
    const s = await summarizeSession("s", file)
    expect(s!.files).toEqual([{ path: "/chain.ts", additions: 1, deletions: 1 }])
  })

  it("records a failing tool result", async () => {
    write([
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "false" } }]),
      toolResult("t1", true),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.lastToolErrored).toBe(true)
  })

  it("derives elapsed time from first and last event", async () => {
    write([
      userText("go", "2026-08-01T10:00:00.000Z"),
      assistant([{ type: "text", text: "done" }], {}, "2026-08-01T10:03:12.000Z"),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.elapsedMs).toBe(192_000)
  })

  it("ignores malformed lines instead of failing the whole session", async () => {
    write([
      "{ not json",
      assistant([{ type: "text", text: "still counted" }], { output_tokens: 3 }),
    ])
    const s = await summarizeSession("s", file)
    expect(s!.tokens.output).toBe(3)
  })

  it("folds Copilot root and nested activity into a useful card", async () => {
    write([
      copilotEvent("session.start", {
        sessionId: "copilot-session",
        selectedModel: "claude-sonnet-4.5",
      }, { timestamp: "2026-08-01T10:00:00.000Z" }),
      copilotEvent("user.message", { content: "Update the file" }, {
        timestamp: "2026-08-01T10:00:01.000Z",
      }),
      copilotEvent("assistant.message", {
        model: "claude-sonnet-4.5",
        content: "I will delegate the edit.",
        toolRequests: [{
          toolCallId: "task-1",
          name: "task",
          arguments: { description: "Update the implementation" },
        }],
      }, { timestamp: "2026-08-01T10:00:02.000Z" }),
      copilotEvent("tool.execution_start", {
        toolCallId: "task-1",
        toolName: "task",
        arguments: { description: "Update the implementation" },
      }),
      copilotEvent("user.message", { content: "Nested prompt" }, { agentId: "agent-1" }),
      copilotEvent("assistant.message", {
        model: "claude-haiku-4.5",
        content: "Nested progress must not replace the root preview.",
        toolRequests: [{
          toolCallId: "edit-1",
          name: "edit",
          arguments: { path: "/workspace/a.ts", old_str: "old", new_str: "new\nline" },
        }],
      }, { agentId: "agent-1" }),
      copilotEvent("tool.execution_start", {
        toolCallId: "edit-1",
        toolName: "edit",
        arguments: { path: "/workspace/a.ts", old_str: "old", new_str: "new\nline" },
      }, { agentId: "agent-1" }),
      copilotEvent("tool.execution_complete", {
        toolCallId: "edit-1",
        success: true,
      }, { agentId: "agent-1" }),
      copilotEvent("tool.execution_complete", { toolCallId: "task-1", success: true }),
      copilotEvent("assistant.usage", {
        model: "claude-sonnet-4.5",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 5,
      }),
      copilotEvent("assistant.usage", {
        model: "claude-haiku-4.5",
        inputTokens: 40,
        outputTokens: 10,
        cacheReadTokens: 8,
        cacheWriteTokens: 2,
      }, { agentId: "agent-1" }),
      copilotEvent("session.shutdown", {
        currentModel: "claude-sonnet-4.5",
        currentTokens: 12_000,
        modelMetrics: {
          "claude-sonnet-4.5": {
            usage: {
              inputTokens: 160,
              outputTokens: 25,
              cacheReadTokens: 40,
              cacheWriteTokens: 10,
            },
          },
          "claude-haiku-4.5": {
            usage: {
              inputTokens: 70,
              outputTokens: 15,
              cacheReadTokens: 20,
              cacheWriteTokens: 5,
            },
          },
        },
      }, { timestamp: "2026-08-01T10:00:09.000Z" }),
    ])

    const s = await summarizeSession("copilot-session", file)
    expect(s).toMatchObject({
      model: "claude-sonnet-4.5",
      turnCount: 1,
      totalToolCalls: 2,
      toolTrail: ["Task", "Edit"],
      currentTool: null,
      lastAssistantText: "I will delegate the edit.",
      lastToolErrored: false,
      tokens: {
        input: 155,
        output: 40,
        cacheRead: 60,
        cacheCreation: 15,
        total: 195,
      },
      context: { used: 12_000 },
      elapsedMs: 9_000,
    })
    expect(s!.files).toEqual([{ path: "/workspace/a.ts", additions: 2, deletions: 1 }])
  })

  it("folds a Codex rollout into a card instead of leaving it blank", async () => {
    write([
      codexRecord("session_meta", { id: "codex-session", cwd: "/workspace" }),
      codexRecord("turn_context", { model: "gpt-5.4" }, "2026-08-01T10:00:00.000Z"),
      codexRecord("event_msg", { type: "user_message", message: "Fix the parser" },
        "2026-08-01T10:00:01.000Z"),
      codexRecord("response_item", {
        type: "custom_tool_call",
        call_id: "call_1",
        name: "exec",
        input: 'const r = await tools.exec_command({cmd:"bun test"});text(r.output)',
      }, "2026-08-01T10:00:02.000Z"),
      codexRecord("response_item", {
        type: "custom_tool_call_output",
        call_id: "call_1",
        output: JSON.stringify({ output: "ok", metadata: { exit_code: 0 } }),
      }, "2026-08-01T10:00:03.000Z"),
      codexRecord("event_msg", {
        type: "patch_apply_end",
        call_id: "exec-1",
        success: true,
        changes: {
          "/workspace/a.ts": {
            type: "update",
            unified_diff: "@@\n old\n-gone\n+kept\n+also kept\n",
          },
          "/workspace/new.ts": { type: "add", content: "one\ntwo\n" },
        },
      }, "2026-08-01T10:00:04.000Z"),
      codexRecord("event_msg", {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 160_000,
            cached_input_tokens: 40_000,
            cache_write_input_tokens: 25_000,
            output_tokens: 12_000,
          },
          last_token_usage: {
            input_tokens: 130_000,
            cached_input_tokens: 30_000,
            cache_write_input_tokens: 20_000,
            output_tokens: 4_000,
          },
          model_context_window: 258_400,
        },
      }, "2026-08-01T10:00:05.000Z"),
      codexRecord("event_msg", {
        type: "task_complete",
        last_agent_message: "Parser fixed.",
      }, "2026-08-01T10:00:06.000Z"),
    ])

    const summary = await summarizeSession("codex-session", file)

    expect(summary).toMatchObject({
      model: "gpt-5.4",
      turnCount: 1,
      totalToolCalls: 1,
      toolTrail: ["exec"],
      lastAssistantText: "Parser fixed.",
      lastToolErrored: false,
      currentTool: null,
      elapsedMs: 6_000,
    })
    // total_token_usage is cumulative, so the card shows it as-is rather than
    // summing every token_count event.
    expect(summary!.tokens).toEqual({
      input: 120_000,
      output: 12_000,
      cacheRead: 40_000,
      cacheCreation: 25_000,
      total: 132_000,
    })
    expect(summary!.context).toEqual({ used: 150_000, limit: 258_400, percent: 58 })
    expect(summary!.files).toEqual([
      { path: "/workspace/a.ts", additions: 2, deletions: 1 },
      { path: "/workspace/new.ts", additions: 2, deletions: 0 },
    ])
  })

  it("counts Codex prompts written only as response items, and an older echo once", async () => {
    const userItem = (text: string) => codexRecord("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    })
    write([
      codexRecord("session_meta", { id: "codex-session" }),
      userItem("<environment_context>\n  <cwd>/workspace</cwd>\n</environment_context>"),
      codexRecord("turn_context", { model: "gpt-5.5" }),
      userItem("Fix the parser"),
    ])
    expect((await summarizeSession("codex-session", file))!.turnCount).toBe(1)

    // An older CLI's echo can land in the next poll; it is still the same prompt.
    appendFileSync(file, [
      codexRecord("event_msg", { type: "user_message", message: "Fix the parser" }, "2026-08-01T10:00:01.000Z"),
      codexRecord("turn_context", { model: "gpt-5.5" }, "2026-08-01T10:00:02.000Z"),
      userItem("Now add a test"),
    ].join("\n") + "\n")
    expect((await summarizeSession("codex-session", file))!.turnCount).toBe(2)
  })

  it("reports a failing Codex tool and keeps an unresolved call current", async () => {
    write([
      codexRecord("session_meta", { id: "codex-session" }),
      codexRecord("response_item", {
        type: "function_call",
        call_id: "call_1",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "bun test" }),
      }),
    ])

    const running = await summarizeSession("codex-session", file)
    expect(running!.currentTool).toMatchObject({ name: "exec_command" })

    appendFileSync(file, codexRecord("response_item", {
      type: "function_call_output",
      call_id: "call_1",
      output: "Process exited with code 1",
    }) + "\n")

    const completed = await summarizeSession("codex-session", file)
    expect(completed!.currentTool).toBeNull()
    expect(completed!.lastToolErrored).toBe(true)
  })

  it("updates a Copilot current tool when its completion is appended", async () => {
    write([
      copilotEvent("session.start", { selectedModel: "gpt-5" }),
      copilotEvent("user.message", { content: "Run it" }),
      copilotEvent("tool.execution_start", {
        toolCallId: "shell-1",
        toolName: "shell",
        arguments: { command: "bun test" },
      }),
    ])

    const running = await summarizeSession("copilot-session", file)
    expect(running!.currentTool).toEqual({ name: "Bash", summary: "bun test" })

    appendFileSync(file, copilotEvent("tool.execution_complete", {
      toolCallId: "shell-1",
      success: false,
      error: { message: "failed" },
    }) + "\n")

    const completed = await summarizeSession("copilot-session", file)
    expect(completed!.currentTool).toBeNull()
    expect(completed!.lastToolErrored).toBe(true)
    expect(completed!.totalToolCalls).toBe(1)
  })
})

describe("summarizeSession — incremental reads", () => {
  it("folds only appended bytes and matches a cold parse of the same content", async () => {
    write([assistant([{ type: "text", text: "first" }], { output_tokens: 4 })])
    const afterFirst = await summarizeSession("s", file)
    expect(afterFirst!.tokens.output).toBe(4)

    appendFileSync(file, assistant([{ type: "text", text: "second" }], { output_tokens: 6 }) + "\n")
    const incremental = await summarizeSession("s", file)
    expect(incremental!.tokens.output).toBe(10)

    // A fresh accumulator over the identical file must agree.
    resetMissionControlCache()
    const cold = await summarizeSession("s", file)
    expect(cold!.tokens.output).toBe(incremental!.tokens.output)
    expect(cold!.totalToolCalls).toBe(incremental!.totalToolCalls)
  })

  it("does not double-count when nothing was appended", async () => {
    write([assistant([{ type: "text", text: "x" }], { output_tokens: 5 })])
    await summarizeSession("s", file)
    const second = await summarizeSession("s", file)
    expect(second!.tokens.output).toBe(5)
  })

  it("holds back a half-written trailing line until the rest arrives", async () => {
    // A live agent is mid-write when the poll lands; parsing the fragment would
    // drop the event entirely once the remainder appends.
    const complete = assistant([{ type: "text", text: "whole" }], { output_tokens: 7 })
    const split = Math.floor(complete.length / 2)
    writeFileSync(file, complete.slice(0, split))

    const partial = await summarizeSession("s", file)
    expect(partial!.tokens.output).toBe(0)

    appendFileSync(file, complete.slice(split) + "\n")
    const whole = await summarizeSession("s", file)
    expect(whole!.tokens.output).toBe(7)
  })

  it("re-reads from scratch when the file shrinks", async () => {
    write([
      assistant([{ type: "text", text: "a" }], { output_tokens: 10 }),
      assistant([{ type: "text", text: "b" }], { output_tokens: 10 }),
    ])
    await summarizeSession("s", file)

    // Rewritten shorter — the accumulator no longer describes this file.
    write([assistant([{ type: "text", text: "only" }], { output_tokens: 3 })])
    const s = await summarizeSession("s", file)
    expect(s!.tokens.output).toBe(3)
  })
})

describe("summarizeSession — a transcript larger than one read", () => {
  /** Bytes the summary folds per read. */
  const FOLD_CHUNK = 4 * 1024 * 1024

  it("folds it in bounded reads and keeps a character split across them whole", async () => {
    const filler = assistant([{ type: "text", text: "y".repeat(8000) }], { output_tokens: 1 })
    const fillers = Math.floor((FOLD_CHUNK - 20_000) / (filler.length + 1))
    // A rocket whose four bytes sit across the first read boundary.
    const tool = (padding: string) => assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { padding, command: "echo 🚀 done" } }])
    const rocketAt = fillers * (filler.length + 1) + tool("").indexOf("🚀")
    write([...Array<string>(fillers).fill(filler), tool("p".repeat(FOLD_CHUNK - 2 - rocketAt)), ...Array<string>(10).fill(filler)])
    expect(readFileSync(file).subarray(FOLD_CHUNK - 2, FOLD_CHUNK + 2).toString()).toBe("🚀")

    const s = await summarizeSession("s", file)
    expect(s!.tokens.output).toBe(fillers + 10)
    expect(s!.currentTool).toEqual({ name: "Bash", summary: "echo 🚀 done" })
    expect(reads.largest).toBeLessThanOrEqual(FOLD_CHUNK)
  })
})

describe("summarizeSession — one long line", () => {
  it("joins a line longer than one read once, not again with every read", async () => {
    const long = assistant([{ type: "text", text: "z".repeat(20 * 1024 * 1024) }], { output_tokens: 3 })
    write([long, assistant([{ type: "text", text: "after" }], { output_tokens: 4 })])
    const joins = vi.spyOn(Buffer, "concat")
    try {
      const s = await summarizeSession("s", file)
      expect(s!.tokens.output).toBe(7)
      const joined = joins.mock.calls.reduce((total, [list]) => total + list.reduce((sum, part) => sum + part.length, 0), 0)
      expect(joined).toBeLessThan(long.length * 1.5)
    } finally {
      joins.mockRestore()
    }
  })
})

describe("summarizeSession — overlapping polls and replaced files", () => {
  it("lets one poll of a path fold at a time", async () => {
    write([userText("one"), assistant([{ type: "text", text: "done" }], { output_tokens: 2 })])
    let reached!: () => void
    let release!: () => void
    const atRead = new Promise<void>((resolve) => { reached = resolve })
    reads.hold = { reached, release: new Promise<void>((resolve) => { release = resolve }) }

    const first = summarizeSession("s", file)
    await atRead
    const second = summarizeSession("s", file)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The second poll has not read while the first one is still folding.
    expect(new Set(reads.log).size).toBe(1)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(b).toEqual(a)
    expect(b!.tokens.output).toBe(2)
  })

  it("starts over on a file replaced under the same path, even where the bytes it resumes after match", async () => {
    const pad = (line: string, length: number) => line.replace('"text":"', `"text":"${" ".repeat(length - line.length)}`)
    const width = 400
    const prompt = pad(userText("alpha"), width)
    const reply = assistant([{ type: "text", text: "same end" }], { output_tokens: 5 })
    write([prompt, reply])
    expect((await summarizeSession("s", file))!.turnCount).toBe(1)

    // The same length up to the old end, the same bytes just before it, but no prompt in it, then one new prompt.
    const notPrompt = pad(assistant([{ type: "text", text: "x" }]), width)
    expect(notPrompt.length).toBe(prompt.length)
    const next = join(dir, "next.jsonl")
    writeFileSync(next, [notPrompt, reply, userText("beta")].join("\n") + "\n")
    renameSync(next, file)

    const replaced = await summarizeSession("s", file)
    resetMissionControlCache()
    expect(replaced).toEqual(await summarizeSession("s", file))
    expect(replaced!.turnCount).toBe(1)
  })
})

describe("summarizeSession — a file rewritten while it is folded", () => {
  it("throws away a fold a same-size rewrite in place raced, and folds the new content next", async () => {
    const pad = (line: string, length: number) => line.replace('"text":"', `"text":"${" ".repeat(length - line.length)}`)
    const width = 400
    const filler = assistant([{ type: "text", text: "y".repeat(4.5 * 1024 * 1024) }], { output_tokens: 1 })
    const modelA = assistant([{ type: "text", text: "end" }], { output_tokens: 2 })
    const modelB = modelA.replace('"model":"claude-opus-5"', '"model":"claude-opus-6"')
    write([pad(userText("alpha"), width), filler, modelA])

    let reached!: () => void
    let release!: () => void
    const pastFirstRead = new Promise<void>((resolve) => { reached = resolve })
    reads.hold = { from: 4 * 1024 * 1024, reached, release: new Promise<void>((resolve) => { release = resolve }) }
    const raced = summarizeSession("s", file)
    await pastFirstRead
    // Same inode, same length: no prompt any more, and a different model at the end.
    const notPrompt = pad(assistant([{ type: "text", text: "x" }]), width)
    writeFileSync(file, [notPrompt, filler, modelB].join("\n") + "\n")
    utimesSync(file, new Date(), new Date(Date.now() + 5_000))
    release()

    expect(await raced).toBeNull()
    const next = await summarizeSession("s", file)
    resetMissionControlCache()
    expect(next).toEqual(await summarizeSession("s", file))
    expect(next).toMatchObject({ turnCount: 0, model: "claude-opus-6" })
  })
})

describe("summarizeSession — a file changed while it is folded", () => {
  const width = 400
  const pad = (line: string, length: number) => line.replace('"text":"', `"text":"${" ".repeat(length - line.length)}`)
  const filler = () => assistant([{ type: "text", text: "y".repeat(4.5 * 1024 * 1024) }], { output_tokens: 1 })
  const end = (model: string) => assistant([{ type: "text", text: "end" }], { output_tokens: 2 }).replace('"model":"claude-opus-5"', `"model":"${model}"`)

  /** Starts a poll of `path` and runs `change` once the poll has read its first 4 MiB. */
  async function pollChangedMidway(path: string, change: () => void) {
    let reached!: () => void
    let release!: () => void
    const pastFirstRead = new Promise<void>((resolve) => { reached = resolve })
    reads.hold = { from: 4 * 1024 * 1024, reached, release: new Promise<void>((resolve) => { release = resolve }) }
    const poll = summarizeSession("s", path)
    await pastFirstRead
    change()
    release()
    return poll
  }

  it("drops a fold a rewrite that grew the file raced, and folds the new content next", async () => {
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    const raced = await pollChangedMidway(file, () => {
      writeFileSync(file, [pad(assistant([{ type: "text", text: "x" }]), width + 3), filler(), end("claude-opus-6")].join("\n") + "\n")
    })

    expect(raced).toBeNull()
    const next = await summarizeSession("s", file)
    resetMissionControlCache()
    expect(next).toEqual(await summarizeSession("s", file))
    expect(next).toMatchObject({ turnCount: 0, model: "claude-opus-6" })
  })

  it("keeps a fold the file only grew under, and folds the appended record next", async () => {
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    const kept = await pollChangedMidway(file, () => appendFileSync(file, `${userText("beta")}\n`))

    expect(kept).toMatchObject({ turnCount: 1 })
    expect(await summarizeSession("s", file)).toMatchObject({ turnCount: 2 })
  })

  it("drops a fold of an archive that changed while it was read", async () => {
    const archive = join(dir, "session.jsonl.zst")
    writeFileSync(archive, zstdCompressSync(Buffer.from([pad(userText("alpha"), width), filler(), end("claude-opus-5")].join("\n") + "\n")))
    const raced = await pollChangedMidway(archive, () => utimesSync(archive, new Date(), new Date(Date.now() + 5_000)))

    expect(raced).toBeNull()
    expect(await summarizeSession("s", archive)).toMatchObject({ turnCount: 1, model: "claude-opus-5" })
  })

  // Windows refuses to rename over or unlink a file that is open, so these races cannot happen there.
  it.skipIf(process.platform === "win32")("drops a fold of a file replaced at its path while it was read", async () => {
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    const next = join(dir, "next.jsonl")
    const raced = await pollChangedMidway(file, () => {
      writeFileSync(next, [userText("beta"), userText("gamma"), end("claude-opus-6")].join("\n") + "\n")
      renameSync(next, file)
    })

    expect(raced).toBeNull()
    const following = await summarizeSession("s", file)
    resetMissionControlCache()
    expect(following).toEqual(await summarizeSession("s", file))
    expect(following).toMatchObject({ turnCount: 2, model: "claude-opus-6" })
  })

  it.skipIf(process.platform === "win32")("drops a fold of a file unlinked while it was read", async () => {
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    expect(await pollChangedMidway(file, () => unlinkSync(file))).toBeNull()
    expect(await summarizeSession("s", file)).toBeNull()
  })

  /** Two archives of the same length, the shorter padded with a skippable frame, with the same mtime. */
  function sameSizedArchives(a: string, b: string): [Buffer, Buffer] {
    const [first, second] = [zstdCompressSync(Buffer.from(a)), zstdCompressSync(Buffer.from(b))]
    const length = Math.max(first.length, second.length) + 16
    const padded = (frame: Buffer) => {
      const skippable = Buffer.alloc(length - frame.length)
      skippable.writeUInt32LE(0x184d2a50, 0)
      skippable.writeUInt32LE(skippable.length - 8, 4)
      return Buffer.concat([frame, skippable])
    }
    return [padded(first), padded(second)]
  }

  it.skipIf(process.platform === "win32")("drops a fold of an archive replaced after it was opened, its size and mtime kept", async () => {
    const archive = join(dir, "session.jsonl.zst")
    const replacement = join(dir, "replacement.jsonl.zst")
    const when = new Date(Date.UTC(2026, 11, 1, 12))
    const [first, second] = sameSizedArchives(
      [userText("alpha"), end("claude-opus-5")].join("\n") + "\n",
      [userText("beta"), userText("gamma"), end("claude-opus-6")].join("\n") + "\n",
    )
    writeFileSync(archive, first)
    utimesSync(archive, when, when)
    reads.afterOpen = () => {
      writeFileSync(replacement, second)
      utimesSync(replacement, when, when)
      renameSync(replacement, archive)
    }

    expect(await summarizeSession("s", archive)).toBeNull()
    expect(await summarizeSession("s", archive)).toMatchObject({ turnCount: 2, model: "claude-opus-6" })
  })

  it("drops a fold of an archive rewritten in place after it was opened", async () => {
    const archive = join(dir, "session.jsonl.zst")
    writeFileSync(archive, zstdCompressSync(Buffer.from([userText("alpha"), end("claude-opus-5")].join("\n") + "\n")))
    reads.afterOpen = () => {
      writeFileSync(archive, zstdCompressSync(Buffer.from([userText("beta"), userText("gamma"), end("claude-opus-6")].join("\n") + "\n")))
      utimesSync(archive, new Date(), new Date(Date.now() + 5_000))
    }

    expect(await summarizeSession("s", archive)).toBeNull()
    expect(await summarizeSession("s", archive)).toMatchObject({ turnCount: 2, model: "claude-opus-6" })
  })

  it("keeps no part of a fold whose check against the file failed", async () => {
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    const raced = await pollChangedMidway(file, () => {
      writeFileSync(file, [pad(assistant([{ type: "text", text: "x" }]), width), filler(), end("claude-opus-6")].join("\n") + "\n")
      utimesSync(file, new Date(), new Date(Date.now() + 5_000))
      // The read that checks the fold against the file, from its start.
      reads.failReadAt = 0
    })

    expect(raced).toBeNull()
    const next = await summarizeSession("s", file)
    resetMissionControlCache()
    expect(next).toEqual(await summarizeSession("s", file))
    expect(next).toMatchObject({ turnCount: 0, model: "claude-opus-6" })
  })

  it("keeps a fold the file only grew under when reads come back short", async () => {
    reads.maxRead = 1024 * 1024
    write([pad(userText("alpha"), width), filler(), end("claude-opus-5")])
    const kept = await pollChangedMidway(file, () => appendFileSync(file, `${userText("beta")}\n`))

    expect(kept).toMatchObject({ turnCount: 1 })
    expect(await summarizeSession("s", file)).toMatchObject({ turnCount: 2 })
  })

  it("leaves no unhandled rejection when closing the transcript fails", async () => {
    write([userText("one")])
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    reads.closeFails = true
    try {
      await expect(summarizeSession("s", file)).rejects.toThrow("close failed")
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      reads.closeFails = false
      process.off("unhandledRejection", unhandled)
    }
  })
})

describe("summarizeSession — devices and inodes that do not agree", () => {
  it.each([
    ["a plain file", "session.jsonl", (text: string) => text],
    ["an archive", "session.jsonl.zst", (text: string) => zstdCompressSync(Buffer.from(text))],
  ])("summarizes %s that did not change, however its device and inode are reported", async (_label, name, encode) => {
    reads.skewIdentity = 1
    const path = join(dir, name)
    const lines = [userText("one"), assistant([{ type: "text", text: "a" }], { output_tokens: 3 })]
    writeFileSync(path, encode(lines.join("\n") + "\n"))
    expect(await summarizeSession("s", path)).toMatchObject({ turnCount: 1, tokens: { output: 3 } })

    lines.push(assistant([{ type: "text", text: "b" }], { output_tokens: 4 }))
    writeFileSync(path, encode(lines.join("\n") + "\n"))
    expect(await summarizeSession("s", path)).toMatchObject({ turnCount: 1, tokens: { output: 7 } })
  })
})

describe("summarizeSession — corruption and rewrite guards", () => {
  it("keeps a multi-byte character whole when a poll lands mid-character", async () => {
    // The rocket is 4 UTF-8 bytes. Decoding the two halves separately yields
    // U+FFFD on both sides — JSON.parse survives it, so the damage is silent
    // and permanent for the life of the process.
    const line = assistant([{
      type: "tool_use", id: "t1", name: "Bash", input: { command: "echo 🚀 done" },
    }])
    const bytes = Buffer.from(line + "\n", "utf8")
    const rocket = Buffer.from("🚀", "utf8")
    const split = bytes.indexOf(rocket) + 2 // mid-character

    writeFileSync(file, bytes.subarray(0, split))
    await summarizeSession("s", file)
    appendFileSync(file, bytes.subarray(split))

    const s = await summarizeSession("s", file)
    expect(s!.currentTool).toEqual({ name: "Bash", summary: "echo 🚀 done" })
  })

  it("rebuilds when a file is rewritten to a larger size", async () => {
    // Size alone only catches a shrink. A rewrite that lands larger would keep
    // the old totals and fold the new bytes in at an offset that is now
    // mid-line, leaving the card reporting work that no longer exists.
    write([
      assistant([{ type: "tool_use", id: "a", name: "Bash", input: {} }], { output_tokens: 15 }),
      assistant([{ type: "tool_use", id: "b", name: "Bash", input: {} }], { output_tokens: 15 }),
      assistant([{ type: "tool_use", id: "c", name: "Bash", input: {} }], { output_tokens: 15 }),
      assistant([{ type: "tool_use", id: "d", name: "Bash", input: {} }], { output_tokens: 15 }),
    ])
    const stale = await summarizeSession("s", file)
    expect(stale!.totalToolCalls).toBe(4)

    // One event, padded so the file ends up strictly LARGER than before —
    // otherwise the shrink check catches it and the guard is never exercised.
    const before = statSync(file).size
    write([assistant(
      [{ type: "tool_use", id: "z", name: "Bash", input: { command: "x".repeat(4000) } }],
      { output_tokens: 15 },
    )])
    expect(statSync(file).size).toBeGreaterThan(before)

    const s = await summarizeSession("s", file)
    expect(s!.totalToolCalls).toBe(1)
    expect(s!.tokens.output).toBe(15)
  })

  it("keeps every card some grid still polls warm, however many sessions the grids show", async () => {
    write([assistant([{ type: "text", text: "first" }], { output_tokens: 4 })])
    const first = await summarizeSession("s", file)
    for (let index = 0; index < 300; index += 1) {
      const other = join(dir, `other-${index}.jsonl`)
      writeFileSync(other, assistant([{ type: "text", text: "other" }]) + "\n")
      await summarizeSession(`other-${index}`, other)
    }
    expect(await summarizeSession("s", file)).toBe(first)
  })

  it("still folds a plain append without re-reading from the start", async () => {
    write([assistant([{ type: "text", text: "one" }], { output_tokens: 4 })])
    await summarizeSession("s", file)
    appendFileSync(file, assistant([{ type: "text", text: "two" }], { output_tokens: 6 }) + "\n")

    const s = await summarizeSession("s", file)
    expect(s!.tokens.output).toBe(10)
  })
})


describe("structured edit results", () => {
  it("removes a staged operation on append without removing earlier applied edits", async () => {
    write([
      assistant([{ type: "tool_use", id: "first", name: "Edit", input: { file_path: "/a", old_string: "a", new_string: "b" } }]),
      toolResult("first"),
      assistant([{ type: "tool_use", id: "pending", name: "Edit", input: { file_path: "/a", old_string: "b", new_string: "c\nd" } }]),
      assistant([{ type: "tool_use", id: "new", name: "Write", input: { file_path: "/new", content: "pending" } }]),
    ])
    await summarizeSession("s", file)
    for (const id of ["pending", "new"]) appendFileSync(file, JSON.stringify({ type: "user", toolUseResult: { staged: true }, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] } }) + "\n")
    const summary = await summarizeSession("s", file)
    expect(summary!.files).toEqual([{ path: "/a", additions: 1, deletions: 1 }])
    resetMissionControlCache()
    expect((await summarizeSession("s", file))!.files).toEqual(summary!.files)
  })

  it("counts returned Bash diffs only once on incremental reads", async () => {
    write([
      assistant([{ type: "tool_use", id: "bash", name: "Bash", input: { command: "python3 update.py" } }]),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash" }] }, toolUseResult: { bashEditDiff: { files: [{ filePath: "/a", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-before", "+after"] }] }], moreFiles: 0 } } }),
    ])
    for (let i = 0; i < 2; i++) expect((await summarizeSession("s", file))!.files).toEqual([{ path: "/a", additions: 1, deletions: 1 }])
  })
})


it("keeps repeated and opposing hunks in a returned Bash diff", async () => {
  write([
    assistant([{ type: "tool_use", id: "bash", name: "Bash", input: { command: "python3 update.py" } }]),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash" }] }, toolUseResult: { bashEditDiff: {
      files: [{ filePath: "/a", hunks: [["-old", "+new"], ["-old", "+new"], ["-new", "+old"]].map((lines, i) => ({
        oldStart: i * 10 + 1, oldLines: 1, newStart: i * 10 + 1, newLines: 1, lines,
      })) }], moreFiles: 0,
    } } }),
  ])
  expect((await summarizeSession("s", file))!.files).toEqual([{ path: "/a", additions: 3, deletions: 3 }])
})
