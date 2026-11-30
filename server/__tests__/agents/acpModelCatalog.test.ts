// @vitest-environment node
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as acp from "@agentclientprotocol/sdk"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createAcpModelCatalog } from "../../agents/acpModelCatalog"

type Answer = (params: Record<string, unknown>) => unknown
const NEVER = () => new Promise(() => {})
const selector = (current: string, ...models: string[]) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: models.map((value) => ({ value, name: value })) }]
const rows = (...values: string[]) => ["", ...values]

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cogpit-acp-catalog-")) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }) })

function catalogOf(capabilities: acp.AgentCapabilities, answers: Record<string, Answer>, connected: () => Promise<void> = async () => {}) {
  let created = 0
  const all: Record<string, Answer> = {
    "session/new": () => ({ sessionId: `native-${++created}`, configOptions: selector("a", "a", "b") }),
    "session/set_config_option": ({ value }) => ({ configOptions: selector(String(value), "a", "b") }),
    "session/close": () => ({}),
    ...answers,
  }
  const asked: string[] = []
  const request = async (method: string, params: Record<string, unknown>) => {
    asked.push(params.sessionId ? `${method} ${params.sessionId}` : method)
    return all[method]!(params)
  }
  const connection = { agent: { request } } as unknown as acp.ClientConnection
  const catalog = createAcpModelCatalog({ kind: "acp", sessionsRoot: () => root, connect: async () => { await connected(); return { connection, capabilities } } })
  const read = async () => (await catalog.read())?.map((row) => row.value) ?? null
  return { catalog, read, asked, opened: () => asked.filter((line) => /session\/(new|load|resume)/.test(line)) }
}
const saved = () => { try { return readFileSync(join(root, ".model-probe"), "utf8") } catch { return null } }

describe("an agent that cannot close a session", () => {
  it("keeps one open for the connection and asks it for its options again", async () => {
    const models = ["a", "b"]
    const { read, opened, catalog } = catalogOf({}, { "session/set_config_option": ({ value }) => ({ configOptions: selector(String(value), ...models) }) })
    expect(await read()).toEqual(rows("a", "b"))
    models.push("c")
    expect(await read()).toEqual(rows("a", "b", "c"))
    expect(opened()).toEqual(["session/new"])
    catalog.reset()
    await read()
    expect(opened()).toEqual(["session/new", "session/new"])
  })

  it("is reopened when it first offered no models", async () => {
    const { read, opened } = catalogOf({ loadSession: true }, {
      "session/new": () => ({ sessionId: "native-1" }),
      "session/load": () => ({ configOptions: selector("a", "a", "b") }),
    })
    expect(await read()).toBeNull()
    expect(await read()).toEqual(rows("a", "b"))
    expect(await read()).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new", "session/load native-1"])
  })

  it("is asked for no second session when it offers no models and reopens none", async () => {
    const { read, opened } = catalogOf({}, { "session/new": () => ({ sessionId: "native-1" }) })
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(opened()).toEqual(["session/new"])
  })

  it("learns of models the agent announces later for that session alone", async () => {
    const { read, opened, catalog } = catalogOf({}, { "session/new": () => ({ sessionId: "native-1" }) })
    expect(await read()).toBeNull()
    catalog.update("someone-else", selector("x", "x") as acp.SessionConfigOption[])
    expect(await read()).toBeNull()
    catalog.update("native-1", selector("a", "a", "b") as acp.SessionConfigOption[])
    expect(await read()).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new"])
  })

  it("starts over after a read that failed", async () => {
    let fails = true
    const { read, opened } = catalogOf({}, { "session/set_config_option": ({ value }) => { if (fails) throw new Error("Session not found"); return { configOptions: selector(String(value), "a", "b") } } })
    expect(await read()).toBeNull()
    fails = false
    expect(await read()).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new", "session/new"])
  })
})

describe("an agent that stops answering", () => {
  it("still gives the models it listed, and starts with another session, when a close never returns", async () => {
    vi.useFakeTimers()
    const { read, opened } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, { "session/close": NEVER })
    const reading = read()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await reading).toEqual(rows("a", "b"))
    expect(saved()).toBeNull()
    const again = read()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await again).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new", "session/new"])
  })

  it("has no models at the deadline, and is asked afresh next time", async () => {
    const deadlines: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); deadlines.push(controller); return controller.signal })
    let answers = false
    const { read, opened } = catalogOf({ sessionCapabilities: { resume: {} } }, { "session/set_config_option": ({ value }) => answers ? { configOptions: selector(String(value), "a", "b") } : NEVER() })
    const reading = read()
    await vi.waitFor(() => expect(saved()).toBe("native-1"))
    deadlines[0]!.abort(new Error("timed out"))
    expect(await reading).toBeNull()
    answers = true
    expect(await read()).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new", "session/new"])
    expect(saved()).toBe("native-2")
  })

  it("closes a session that arrives after its read gave up, and keeps the one a later read saved", async () => {
    const deadlines: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); deadlines.push(controller); return controller.signal })
    const created: Array<(value: unknown) => void> = []
    const { read, asked } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, { "session/new": () => new Promise((resolve) => created.push(resolve)) })
    const late = read()
    await vi.waitFor(() => expect(created).toHaveLength(1))
    deadlines[0]!.abort(new Error("timed out"))
    expect(await late).toBeNull()
    const retry = read()
    await vi.waitFor(() => expect(created).toHaveLength(2))
    created[1]!({ sessionId: "native-retry", configOptions: selector("a", "a", "b") })
    expect(await retry).toEqual(rows("a", "b"))
    created[0]!({ sessionId: "native-late", configOptions: selector("a", "a", "b") })
    await vi.waitFor(() => expect(asked).toContain("session/close native-late"))
    expect(saved()).toBe("native-retry")
  })

  it("closes a reopened session that arrives after its read gave up", async () => {
    const deadlines: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); deadlines.push(controller); return controller.signal })
    const resumed: Array<(value: unknown) => void> = []
    const { read, asked } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, { "session/resume": () => new Promise((resolve) => resumed.push(resolve)) })
    expect(await read()).toEqual(rows("a", "b"))
    const late = read()
    await vi.waitFor(() => expect(resumed).toHaveLength(1))
    deadlines[1]!.abort(new Error("timed out"))
    expect(await late).toBeNull()
    expect(await read()).toEqual(rows("a", "b"))
    const closes = () => asked.filter((line) => line === "session/close native-1").length
    expect(closes()).toBe(1)
    resumed[0]!({ configOptions: selector("a", "a", "b") })
    await vi.waitFor(() => expect(closes()).toBe(2))
    expect(saved()).toBe("native-2")
  })

  it("asks nothing for a read that gave up while the agent was still starting", async () => {
    const deadlines: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); deadlines.push(controller); return controller.signal })
    writeFileSync(join(root, ".model-probe"), "native-saved")
    let started!: () => void
    const starting = new Promise<void>((resolve) => { started = resolve })
    const { read, asked, opened } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, { "session/resume": () => ({ configOptions: selector("a", "a", "b") }) }, () => starting)
    const late = read()
    deadlines[0]!.abort(new Error("timed out"))
    expect(await late).toBeNull()
    const retry = read()
    started()
    expect(await retry).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/resume native-saved"])
    expect(asked.filter((line) => line.startsWith("session/close"))).toEqual(["session/close native-saved"])
    expect(saved()).toBe("native-saved")
  })

  it("leaves a later read's session alone when an expired read's close gives up", async () => {
    vi.useFakeTimers()
    const deadlines: AbortController[] = []
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); deadlines.push(controller); return controller.signal })
    const { read, opened } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, {
      "session/close": ({ sessionId }) => sessionId === "native-1" ? NEVER() : {},
      "session/resume": () => ({ configOptions: selector("a", "a", "b") }),
    })
    const first = read()
    await vi.advanceTimersByTimeAsync(0)
    deadlines[0]!.abort(new Error("timed out"))
    expect(await first).toBeNull()
    expect(await read()).toEqual(rows("a", "b"))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(saved()).toBe("native-2")
    await read()
    expect(opened()).toEqual(["session/new", "session/new", "session/resume native-2"])
  })

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("does not reopen a session it gave up on, even when its saved id cannot be removed", async () => {
    vi.useFakeTimers()
    const { read, opened } = catalogOf({ sessionCapabilities: { resume: {}, close: {} } }, { "session/close": NEVER })
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    const first = read()
    await vi.advanceTimersByTimeAsync(0)
    chmodSync(root, 0o500)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await first).toEqual(rows("a", "b"))
    expect(warned).toHaveBeenCalled()
    expect(saved()).toBe("native-1")
    const second = read()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await second).toEqual(rows("a", "b"))
    expect(opened()).toEqual(["session/new", "session/new"])
  })
})
