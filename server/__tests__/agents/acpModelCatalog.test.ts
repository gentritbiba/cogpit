// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

function catalogOf(capabilities: acp.AgentCapabilities, answers: Record<string, Answer>) {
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
  const catalog = createAcpModelCatalog({ kind: "acp", sessionsRoot: () => root, connect: async () => ({ connection, capabilities }) })
  const read = async () => (await catalog.read())?.map((row) => row.value) ?? null
  return { catalog, read, asked, opened: () => asked.filter((line) => /session\/(new|load|resume)/.test(line)) }
}
const saved = () => existsSync(join(root, ".model-probe")) ? readFileSync(join(root, ".model-probe"), "utf8") : null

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
})
