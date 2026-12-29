// @vitest-environment node
import { STREAM_HEARTBEAT_FRAME } from "../../../shared/contracts/streamHeartbeat"
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import express from "express"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { WebSocket, WebSocketServer } from "ws"

import { HUB_FORWARDED_HEADER } from "../../../shared/contracts/hub"
import { presenceSentence } from "../../../shared/screen/presence"
import { SCREEN_ACTOR_HEADER, type ScreenHostState, type ScreenServerMessage, type ScreenStatus } from "../../../shared/screen/types"
import type { CoreEndpoint } from "../../core/supervisor"
import { ASLEEP_MESSAGE, FAKE_STATUS, FakeScreenCore } from "./fakeCore"

const hoisted = vi.hoisted(() => ({
  endpoint: null as CoreEndpoint | null,
  /** While set, the core is not ready yet: calls wait for it, as through a core restart. */
  coreReady: null as Promise<void> | null,
  /** What the next waits for the core see, one each, before `coreReady`. */
  readiness: [] as (() => Promise<void>)[],
  admin: true,
  telemetry: vi.fn(),
}))
vi.mock("../../core/supervisor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../core/supervisor")>()),
  whenCoreReady: async () => {
    await hoisted.readiness.shift()?.()
    await hoisted.coreReady
    return hoisted.endpoint!
  },
}))
vi.mock("../../edition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../edition")>()),
  mayActHostWide: () => hoisted.admin,
}))
vi.mock("../../telemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../telemetry")>()),
  recordTelemetry: hoisted.telemetry,
}))

import { getDataRoot, setDataRoot } from "../../config"
import { registerScreenRoutes } from "../../routes/screen"
import { screenActorHeader } from "../../screen/actorHeader"
import { __setScreenCoreTimeoutForTest } from "../../screen/core"
import { ScreenSocketManager } from "../../screen/socket"
import { __resetScreenServiceForTest, screenStoppedBySystem } from "../../screen/service"
import { __resetScreenSettingsForTest, sharingGeneration } from "../../screen/settings"
import { __expireScreenAgentsForTest, __resetScreenStateForTest, addPerson, AGENT_PRESENCE_MS, markPersonControl, noteAgent, onScreenState, screenAdmission, screenHostState, setScreenMode } from "../../screen/state"
import { authMiddleware, bodySizeLimit } from "../../security"
import { attachSocketTransports, type SocketTransports } from "../../socketTransports"

const core = new FakeScreenCore()
let server: Server
let transports: SocketTransports
let origin: string
let dataDir: string
const previousDataRoot = getDataRoot()
let clock = Date.now()

beforeAll(async () => {
  await core.start()
  hoisted.endpoint = core.endpoint
  const app = express()
  app.use(bodySizeLimit)
  app.use(authMiddleware)
  registerScreenRoutes((path, handler) => app.use(path, handler))
  app.use("/api", (_req, res) => void res.status(404).json({ error: "Not found" }))
  server = createServer(app)
  transports = attachSocketTransports(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  origin = `127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await transports.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await core.stop()
  setDataRoot(previousDataRoot)
})

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cogpit-screen-"))
  setDataRoot(dataDir)
  __resetScreenSettingsForTest()
  __resetScreenServiceForTest()
  clock = Date.now()
  __resetScreenStateForTest(() => clock)
  core.reset()
  hoisted.admin = true
  hoisted.readiness = []
  hoisted.telemetry.mockClear()
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

function api(path: string, init: RequestInit = {}) {
  return fetch(`http://${origin}/api/screen${path}`, init)
}

/** What the app's own page sends: a same-origin browser request. */
const browser = () => ({ "content-type": "application/json", origin: `http://${origin}` })

function putMode(mode: string, headers: Record<string, string> = {}) {
  return api("/settings", { method: "PUT", headers: { ...browser(), ...headers }, body: JSON.stringify({ mode }) })
}

function postInput(body: unknown, headers: Record<string, string> = {}) {
  return api("/input", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
}

function putClipboard(text: string, headers: Record<string, string> = {}) {
  return api("/clipboard", { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ text }) })
}

function postWake(body: unknown = {}, headers: Record<string, string> = {}) {
  return api("/wake", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
}

const agentHeader = (sessionId: string, device?: string) => ({ [SCREEN_ACTOR_HEADER]: JSON.stringify({ sessionId, ...(device ? { device } : {}) }) })

describe("/api/screen settings", () => {
  it("is off until a person at this computer turns it on, and keeps the mode in an owner-only file", async () => {
    expect((await (await api("/status")).json() as ScreenStatus).mode).toBe("off")
    const answer = await putMode("control")
    expect(answer.status).toBe(200)
    expect((await answer.json() as ScreenHostState).mode).toBe("control")
    const file = join(dataDir, "screen.json")
    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual({ mode: "control" })
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
    __resetScreenSettingsForTest()
    expect(screenHostState().mode).toBe("control")
  })

  it("refuses a change that comes through a hub, with a machine client's token, or from no browser page", async () => {
    const throughHub = { ...browser(), [HUB_FORWARDED_HEADER]: "1" }
    const withToken = { ...browser(), authorization: "Bearer hub-token" }
    // An older hub sends no marker but strips the Origin, as a script does not send one.
    const noPage = { "content-type": "application/json" }
    for (const headers of [throughHub, withToken, noPage]) {
      const settings = await api("/settings", { method: "PUT", headers, body: JSON.stringify({ mode: "control" }) })
      expect(settings.status).toBe(403)
      expect(await settings.json()).toMatchObject({ code: "SCREEN_SETTINGS_LOCAL_ONLY" })
      const permissions = await api("/permissions", { method: "POST", headers, body: JSON.stringify({ kind: "capture" }) })
      expect(permissions.status).toBe(403)
    }
    expect(screenHostState().mode).toBe("off")
    expect(core.requests).toEqual([])
  })

  it("refuses a mode it does not know", async () => {
    const answer = await putMode("everything")
    expect(answer.status).toBe(400)
    expect(await answer.json()).toMatchObject({ code: "INVALID_REQUEST" })
  })

  it("asks the core for permissions on a direct local request once sharing is on", async () => {
    const ask = () => api("/permissions", { method: "POST", headers: browser(), body: JSON.stringify({ kind: "input" }) })
    const off = await ask()
    expect(off.status).toBe(403)
    expect(await off.json()).toMatchObject({ code: "SCREEN_DISABLED" })
    await setScreenMode("view")
    const answer = await ask()
    expect(answer.status).toBe(200)
    expect(core.requests.at(-1)).toMatchObject({ method: "POST", path: "/v1/screen/permissions", body: { kind: "input" } })
  })
})

describe("/api/screen access and modes", () => {
  it("answers only this computer's administrator", async () => {
    hoisted.admin = false
    for (const [path, method] of [["/status", "GET"], ["/events", "GET"], ["/screenshot", "GET"], ["/wake", "POST"], ["/stop", "POST"], ["/settings", "PUT"]] as const) {
      const answer = await api(path, { method })
      expect(answer.status, path).toBe(403)
      expect(await answer.json(), path).toMatchObject({ code: "FORBIDDEN" })
    }
  })

  it("refuses everything but status and settings while sharing is off", async () => {
    for (const answer of [await api("/screenshot"), await postWake(), await postInput({ events: [{ type: "text", text: "x" }] }), await api("/clipboard")]) {
      expect(answer.status).toBe(403)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_DISABLED" })
    }
    expect(core.requests).toEqual([])
  })

  it("serves screenshots but no input or clipboard in view mode", async () => {
    await setScreenMode("view")
    const shot = await api("/screenshot?display=d1&maxWidth=640&maxHeight=640")
    expect(shot.status).toBe(200)
    expect(shot.headers.get("x-screen-width")).toBe("640")
    expect(Buffer.from(await shot.arrayBuffer()).toString()).toBe("fake-image")
    expect(core.requests.at(-1)?.query.get("maxWidth")).toBe("640")
    for (const answer of [await postInput({ events: [{ type: "text", text: "x" }] }), await api("/clipboard"), await putClipboard("x")]) {
      expect(answer.status).toBe(403)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_VIEW_ONLY" })
    }
  })

  it("passes input and the clipboard to the core in control mode", async () => {
    await setScreenMode("control")
    expect((await postInput({ display: "d2", events: [{ type: "click", x: 0.5, y: 0.25 }] })).status).toBe(204)
    expect(core.requests.at(-1)).toMatchObject({ path: "/v1/screen/input", body: { display: "d2", events: [{ type: "click", x: 0.5, y: 0.25 }] } })
    expect(await (await api("/clipboard")).json()).toEqual({ text: "remote text" })
    const putText = (body: unknown) => api("/clipboard", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    expect(await (await putText({ text: "pasted" })).json()).toEqual({ text: "pasted" })
    expect(core.clipboard).toBe("pasted")
    // 600 KiB of newlines is within the core's 1 MiB of text, though twice that once escaped.
    const newlines = "\n".repeat(600 * 1024)
    expect((await putText({ text: newlines })).status).toBe(200)
    expect(core.clipboard).toBe(newlines)
    for (const body of [{ text: 5 }, null, { text: "x".repeat(1024 * 1024 + 1) }]) {
      const refused = await putText(body)
      expect(refused.status).toBe(400)
      expect(await refused.json()).toMatchObject({ code: "INVALID_REQUEST" })
    }
  })

  it("answers the core's own refusals and checks the shape of input", async () => {
    await setScreenMode("control")
    const refused = await postInput({ events: [{ type: "key", code: "Bogus", action: "down" }] })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: "INVALID_REQUEST", error: "Unknown key code Bogus" })
    for (const body of [{}, { events: [] }, { events: [{ type: "teleport" }] }, { events: [{ type: "text", text: 5 }] }]) {
      expect((await postInput(body)).status).toBe(400)
    }
  })

  it("reports an unavailable screen when the core has no screen routes", async () => {
    core.missing = true
    const status = await (await api("/status")).json() as ScreenStatus
    expect(status).toMatchObject({ available: false, backend: null, displays: [], mode: "off" })
    expect(status.reason).toMatch(/no screen support/)
  })
})

describe("POST /api/screen/wake", () => {
  it("turns a sleeping display on in view only, as the screenshot that found it asleep asks", async () => {
    await setScreenMode("view")
    core.asleep = true
    const asleep = await api("/screenshot")
    expect(asleep.status).toBe(409)
    expect(await asleep.json()).toMatchObject({ code: "SCREEN_DISPLAY_ASLEEP" })
    expect(screenHostState().mode).toBe("view")

    expect((await postWake({ display: "d2" })).status).toBe(204)
    expect(core.requests.at(-1)).toMatchObject({ method: "POST", path: "/v1/screen/wake", body: { display: "d2" } })
    expect((await api("/screenshot")).status).toBe(200)
  })

  it("sends the primary display's wake with no display", async () => {
    await setScreenMode("control")
    expect((await postWake({})).status).toBe(204)
    expect(core.requests.filter((request) => request.path === "/v1/screen/wake").map((request) => request.body)).toEqual([{}])
  })

  it("checks the display's shape and passes on the core's answer for one it does not know", async () => {
    await setScreenMode("view")
    for (const body of [{ display: 2 }, [], 42, "d1", null]) {
      const wrong = await postWake(body)
      expect(wrong.status, JSON.stringify(body)).toBe(400)
      expect(await wrong.json()).toMatchObject({ code: "INVALID_REQUEST" })
    }
    const empty = await api("/wake", { method: "POST" })
    expect(empty.status).toBe(400)
    expect(await empty.json()).toMatchObject({ code: "INVALID_REQUEST" })
    expect(core.requests.filter((request) => request.path === "/v1/screen/wake")).toEqual([])
    const unknown = await postWake({ display: "d9" })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ code: "SCREEN_DISPLAY_NOT_FOUND" })
    expect(screenHostState().agentActivity).toBeNull()
  })

  it("counts as watching, whatever the headers say, and captions the wake", async () => {
    await setScreenMode("view")
    await postWake({}, agentHeader("agent-1", "laptop"))
    expect(screenHostState().presence).toEqual([expect.objectContaining({ kind: "agent", sessionId: "agent-1", device: "laptop", control: false })])
    expect(screenHostState().agentActivity).toEqual({ sessionId: "agent-1", summary: "Woke the display", at: expect.any(String) })
    await postWake()
    expect(screenHostState().presence).toContainEqual({ kind: "agent", label: "this computer", since: expect.any(String), control: false })
    expect(screenHostState().agentActivity).toEqual({ summary: "Woke the display", at: expect.any(String) })

    // An agent controlling the screen stays controlling after it wakes it.
    await setScreenMode("control")
    await postInput({ events: [{ type: "text", text: "x" }] }, agentHeader("agent-1", "laptop"))
    await postWake({}, agentHeader("agent-1", "laptop"))
    expect(screenHostState().presence.find((each) => each.sessionId === "agent-1")).toMatchObject({ control: true })
  })

  it("does not caption a wake the core refused", async () => {
    await setScreenMode("view")
    core.missing = true
    expect((await postWake()).status).toBe(501)
    expect(screenHostState().agentActivity).toBeNull()
  })
})

describe("agent presence and activity", () => {
  it("counts an agent's screenshot as watching and its input as control, for 30 s", async () => {
    await setScreenMode("control")
    await api("/status")
    await api("/screenshot", { headers: agentHeader("agent-1", "laptop") })
    expect(screenHostState().presence).toEqual([expect.objectContaining({ kind: "agent", sessionId: "agent-1", device: "laptop", control: false, label: "Agent agent-1" })])
    expect(hoisted.telemetry).toHaveBeenCalledWith("screen.started", { actor: "agent", remote: true, backend: "fake" })

    await postInput({ events: [{ type: "move", x: 0.1, y: 0.2 }, { type: "scroll", dx: 0, dy: 3 }] }, agentHeader("agent-1", "laptop"))
    const state = screenHostState()
    expect(state.presence[0]).toMatchObject({ control: true })
    expect(state.agentActivity).toMatchObject({ sessionId: "agent-1", summary: "Scrolled", display: "d1", point: { x: 0.1, y: 0.2 } })
    expect(hoisted.telemetry).toHaveBeenCalledTimes(1)

    clock += AGENT_PRESENCE_MS
    __expireScreenAgentsForTest()
    expect(screenHostState().presence).toEqual([])
  })

  it("does not bring an agent back for a call that finished after Stop, even once sharing is on again", async () => {
    await setScreenMode("control")
    const admitted = screenAdmission()
    await setScreenMode("off")
    noteAgent({ sessionId: "late", label: "this computer" }, admitted, true, { summary: "Clicked" })
    expect(screenHostState()).toEqual({ mode: "off", presence: [], agentActivity: null })
    await setScreenMode("control")
    noteAgent({ sessionId: "late", label: "this computer" }, admitted, true, { summary: "Clicked" })
    expect(screenHostState().presence).toEqual([])
    noteAgent({ sessionId: "current", label: "this computer" }, screenAdmission(), true, { summary: "Clicked" })
    expect(screenHostState().presence).toEqual([expect.objectContaining({ sessionId: "current" })])
  })

  it("labels an agent by its session's title where the caller sent one, else by its short id", async () => {
    await setScreenMode("view")
    const shot = (sessionId: string, name: unknown, device?: string) =>
      api("/screenshot", { headers: { [SCREEN_ACTOR_HEADER]: JSON.stringify({ sessionId, name, ...(device ? { device } : {}) })
        // As the CLI sends it: a header carries ASCII only.
        .replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`) } })
    const label = (sessionId: string) => screenHostState().presence.find((each) => each.sessionId === sessionId)?.label
    const long = `Port the ${"very ".repeat(100)}long title`

    await shot("agent-a", "Fix  the\nlogin bug", "laptop")
    expect(label("agent-a")).toBe("Fix the login bug")
    // The device stays in its own field; the banner and the indicator name it once.
    expect(screenHostState().presence.find((each) => each.sessionId === "agent-a")).toMatchObject({ device: "laptop" })
    expect(presenceSentence(screenHostState().presence.filter((each) => each.sessionId === "agent-a"))).toBe("Your screen is being watched by Fix the login bug (laptop)")
    // A name from another machine: no control or text-direction characters, at most 80 characters.
    await shot("agent-b", "Fix\u0007 the\u202e bug\u0000\u2066\u061c", undefined)
    expect(label("agent-b")).toBe("Fix the bug")
    await shot("agent-c", long)
    expect(label("agent-c")).toBe(`${[...long].slice(0, 79).join("").trimEnd()}…`)
    expect([...label("agent-c")!].length).toBeLessThanOrEqual(80)
    // Missing, not a string, or nothing left once cleaned: no name.
    for (const [sessionId, name] of [["agent-d-0123", undefined], ["agent-e-0123", 42], ["agent-f-0123", { evil: true }], ["agent-g-0123", " \u0007\u202e "]] as const) {
      await shot(sessionId, name)
      expect(label(sessionId)).toBe(`Agent ${sessionId.slice(0, 8)}`)
    }
    // A later good name relabels it; a later bad one leaves the label alone.
    await shot("agent-a", "Renamed", "laptop")
    expect(label("agent-a")).toBe("Renamed")
    await shot("agent-a", "\u0000", "laptop")
    expect(label("agent-a")).toBe("Renamed")
  })

  it("keeps one entry for an agent on another device whose title changes", async () => {
    await setScreenMode("view")
    for (const name of ["Fix the login bug", "🚀".repeat(80)]) {
      await api("/screenshot", { headers: { [SCREEN_ACTOR_HEADER]: screenActorHeader({ sessionId: "agent-r", device: "💻".repeat(80), name }) } })
    }
    const agents = screenHostState().presence.filter((each) => each.kind === "agent")
    expect(agents).toHaveLength(1)
    expect(agents[0]!.label.startsWith("🚀")).toBe(true)
  })

  it("counts every request, one that names no session as one entry for where it came from", async () => {
    await setScreenMode("control")
    const local = () => screenHostState().presence.filter((each) => each.label === "this computer")
    await api("/screenshot")
    expect(screenHostState().presence).toEqual([{ kind: "agent", label: "this computer", since: expect.any(String), control: false }])
    await api("/clipboard")
    expect(local()).toEqual([expect.objectContaining({ control: false })])
    await putClipboard("pasted")
    expect(local()).toEqual([expect.objectContaining({ control: true })])
    expect(screenHostState().agentActivity).toEqual({ summary: "Replaced the clipboard", at: expect.any(String) })
    await postInput({ events: [{ type: "text", text: "hello" }] })
    expect(screenHostState().agentActivity).toEqual({ summary: "Typed 5 characters", at: expect.any(String) })

    // Through a hub: by the hub's device, or as a hub when an older one names none.
    const fromLaptop = { [HUB_FORWARDED_HEADER]: "1", [SCREEN_ACTOR_HEADER]: JSON.stringify({ device: "laptop" }) }
    await api("/screenshot", { headers: fromLaptop })
    await api("/clipboard", { headers: fromLaptop })
    await api("/screenshot", { headers: { [HUB_FORWARDED_HEADER]: "1" } })
    expect(screenHostState().presence.map(({ kind, label, device, sessionId, control }) => ({ kind, label, device, sessionId, control }))).toEqual([
      { kind: "agent", label: "this computer", device: undefined, sessionId: undefined, control: true },
      { kind: "agent", label: "laptop", device: "laptop", sessionId: undefined, control: false },
      { kind: "agent", label: "a hub", device: undefined, sessionId: undefined, control: false },
    ])
    expect(hoisted.telemetry).toHaveBeenCalledWith("screen.started", { actor: "agent", remote: true, backend: "unknown" })

    // Like an agent's, gone 30 s after its last request.
    clock += AGENT_PRESENCE_MS
    __expireScreenAgentsForTest()
    expect(screenHostState().presence).toEqual([])
  })

  it("counts typed text in characters, as the core does", async () => {
    await setScreenMode("control")
    expect((await postInput({ events: [{ type: "text", text: "😀".repeat(10_000) }] })).status).toBe(204)
    expect(screenHostState().agentActivity?.summary).toBe("Typed 10000 characters")
    const tooLong = await postInput({ events: [{ type: "text", text: "😀".repeat(10_001) }] })
    expect(tooLong.status).toBe(400)
    expect(await tooLong.json()).toMatchObject({ error: "text must be a string of at most 10000 characters" })
  })

  it("places a drag at its end and a double click by its count", async () => {
    await setScreenMode("control")
    await postInput({ display: "d2", events: [{ type: "drag", from: { x: 0, y: 0 }, to: { x: 0.6, y: 0.7 } }] }, agentHeader("a"))
    expect(screenHostState().agentActivity).toMatchObject({ summary: "Dragged", display: "d2", point: { x: 0.6, y: 0.7 } })
    await postInput({ events: [{ type: "click", x: 0.3, y: 0.3, count: 2, button: "right" }] }, agentHeader("a"))
    expect(screenHostState().agentActivity?.summary).toBe("Double-clicked with the right button")
    await postInput({ events: [{ type: "text", text: "secret" }] }, agentHeader("a"))
    expect(screenHostState().agentActivity).toEqual(expect.objectContaining({ summary: "Typed 6 characters" }))
    expect(screenHostState().agentActivity?.point).toBeUndefined()
  })

  it("counts nobody as controlling below control, until they send input again", async () => {
    await setScreenMode("control")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "x" }] }))
    await postInput({ events: [{ type: "move", x: 0.5, y: 0.5 }] }, agentHeader("agent-v"))
    await until(() => screenHostState().presence.filter((each) => each.control).length === 2, "both controlling")

    await setScreenMode("view")
    expect(screenHostState().presence.map((each) => each.control)).toEqual([false, false])
    await setScreenMode("control")
    expect(screenHostState().presence.map((each) => each.control)).toEqual([false, false])
    // Still present: the agent's input counts as being there.
    expect(screenHostState().presence.find((each) => each.kind === "agent")).toBeDefined()
    viewer.ws.close()
  })

  it.each([
    ["view", ["view"]],
    ["view and back to control", ["view", "control"]],
  ] as const)("counts input let in under control but finished after a drop to %s as presence only", async (_what, modes) => {
    await setScreenMode("control")
    core.hold.add("POST /v1/screen/input")
    const sending = postInput({ events: [{ type: "move", x: 0.5, y: 0.5 }] }, agentHeader("agent-late"))
    await until(() => core.requests.some((request) => request.path === "/v1/screen/input"), "the input at the core")
    try {
      for (const mode of modes) await setScreenMode(mode)
    } finally {
      core.release()
    }
    expect((await sending).status).toBe(204)
    expect(screenHostState().presence).toEqual([expect.objectContaining({ sessionId: "agent-late", control: false })])
    expect(screenHostState().agentActivity).toBeNull()
  })

  it("still answers an input the fake core held when it is reset", async () => {
    await setScreenMode("control")
    core.hold.add("POST /v1/screen/input")
    const sending = postInput({ events: [{ type: "text", text: "x" }] })
    await until(() => core.requests.some((request) => request.path === "/v1/screen/input"), "the input at the core")
    core.reset()
    expect((await sending).status).toBe(204)
  })

  it("tells every listener a change made while it was being told, after the round, with the state as it is then", async () => {
    await setScreenMode("control")
    const key = {}
    addPerson(key, { label: "someone" })
    const seen: boolean[] = []
    const first = onScreenState(() => markPersonControl(key))
    const second = onScreenState((state) => seen.push(state.presence[0]!.control))
    const postMessage = vi.fn()
    const processWithPort = process as NodeJS.Process & { parentPort?: unknown }
    processWithPort.parentPort = { postMessage }
    try {
      await setScreenMode("view")
      await setScreenMode("control")
      // The person was marked from inside the round that announced control: the next round says so.
      expect(seen.at(-1)).toBe(true)
      expect(postMessage).toHaveBeenLastCalledWith({ type: "screen-state", state: expect.objectContaining({ presence: [expect.objectContaining({ control: true })] }) })
    } finally {
      first()
      second()
      delete processWithPort.parentPort
    }
  })

  it("tells the Electron main process about every change", async () => {
    const postMessage = vi.fn()
    const processWithPort = process as NodeJS.Process & { parentPort?: unknown }
    processWithPort.parentPort = { postMessage }
    try {
      await setScreenMode("view")
      expect(postMessage).toHaveBeenLastCalledWith({ type: "screen-state", state: expect.objectContaining({ mode: "view", presence: [] }) })
    } finally {
      delete processWithPort.parentPort
    }
  })
})

describe("GET /api/screen/events", () => {
  it("sends the state at once as an unnamed event, then every change", async () => {
    const controller = new AbortController()
    const response = await api("/events", { signal: controller.signal })
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffered = ""
    const nextFrame = async () => {
      while (!buffered.includes("\n\n")) buffered += decoder.decode((await reader.read()).value)
      const end = buffered.indexOf("\n\n")
      const event = buffered.slice(0, end)
      buffered = buffered.slice(end + 2)
      return event
    }
    const nextEvent = async () => {
      let event = await nextFrame()
      while (`${event}\n\n` === STREAM_HEARTBEAT_FRAME) event = await nextFrame()
      return event
    }
    const first = await nextEvent()
    expect(first.startsWith("data: ")).toBe(true)
    expect(JSON.parse(first.slice(6))).toEqual({ type: "state", state: { mode: "off", presence: [], agentActivity: null } })
    await putMode("view")
    expect(JSON.parse((await nextEvent()).slice(6)).state.mode).toBe("view")
    controller.abort()
  })
})

// ── /__screen ─────────────────────────────────────────────────────────────

interface Viewer {
  ws: WebSocket
  messages: ScreenServerMessage[]
  closed: Promise<{ code: number; reason: string }>
}

async function openViewer(query = "", headers: Record<string, string> = {}): Promise<Viewer> {
  const ws = new WebSocket(`ws://${origin}/__screen${query}`, { headers })
  const messages: ScreenServerMessage[] = []
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()) as ScreenServerMessage)
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })))
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve())
    ws.once("error", reject)
  })
  return { ws, messages, closed }
}

/** What every open viewer gets when sharing goes off: why, then the state, then the close. */
async function expectToldOff(viewer: Viewer, code: "SCREEN_STOPPED" | "SCREEN_DISABLED", message?: string): Promise<void> {
  expect(await viewer.closed).toEqual({ code: 1008, reason: "Screen sharing was turned off" })
  expect(viewer.messages.slice(-2)).toEqual([
    { type: "error", code, message: message ?? expect.any(String) },
    { type: "state", state: expect.objectContaining({ mode: "off" }) },
  ])
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("/__screen", () => {
  it("closes at once while sharing is off", async () => {
    const viewer = await openViewer()
    expect(await viewer.closed).toEqual({ code: 1008, reason: "Screen sharing is off" })
    expect(viewer.messages).toEqual([expect.objectContaining({ type: "error", code: "SCREEN_DISABLED" })])
  })

  it("closes for anyone who may not act on this computer", async () => {
    await setScreenMode("view")
    hoisted.admin = false
    const viewer = await openViewer()
    expect((await viewer.closed).code).toBe(1008)
  })

  it("relays the core's stream with its own query, then the state, and counts the viewer present", async () => {
    await setScreenMode("view")
    const viewer = await openViewer("?display=d2&maxWidth=800&token=nope&other=1")
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    expect(viewer.messages[0]).toMatchObject({ type: "hello" })
    const state = viewer.messages.find((message) => message.type === "state")
    expect(state).toMatchObject({ state: { mode: "view", presence: [expect.objectContaining({ kind: "person", label: "this computer", control: false })] } })
    expect(Object.fromEntries(core.streamQueries[0])).toEqual({ display: "d2", maxWidth: "800" })
    expect(hoisted.telemetry).toHaveBeenCalledWith("screen.started", { actor: "person", remote: false, backend: "fake" })
    viewer.ws.close()
    await viewer.closed
    await until(() => screenHostState().presence.length === 0, "the viewer to leave")
  })

  it("labels a viewer that came through a hub with the hub's name", async () => {
    await setScreenMode("view")
    const viewer = await openViewer("", { [SCREEN_ACTOR_HEADER]: JSON.stringify({ device: "omarchy" }) })
    await until(() => screenHostState().presence.length === 1, "the viewer")
    expect(screenHostState().presence[0]).toMatchObject({ kind: "person", label: "omarchy", device: "omarchy" })
    viewer.ws.close()
  })

  it("drops input in view mode and tells the viewer, and passes it on in control mode", async () => {
    await setScreenMode("view")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "no" }] }))
    viewer.ws.send(Buffer.from(JSON.stringify({ type: "input", events: [] })), { binary: true })
    viewer.ws.send("not json")
    viewer.ws.send('{"type":"input","events":[],"type":"ack"}')
    viewer.ws.send(JSON.stringify({ type: "ack", seq: 1 }))
    await until(() => core.streamMessages.length === 2, "the acks")
    // A message reaches the core as the server read it: the duplicate key is gone.
    expect(core.streamMessages).toEqual([{ type: "ack", events: [] }, { type: "ack", seq: 1 }])
    expect(core.streamOther).toBe(0)
    expect(viewer.messages).toContainEqual(expect.objectContaining({ type: "error", code: "SCREEN_VIEW_ONLY" }))

    await setScreenMode("control")
    await until(() => viewer.messages.some((message) => message.type === "state" && message.state.mode === "control"), "the control state")
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "yes" }] }))
    await until(() => core.streamMessages.length === 3, "the input")
    expect(core.streamMessages[2]).toEqual({ type: "input", events: [{ type: "text", text: "yes" }] })
    await until(() => screenHostState().presence[0]?.control === true, "the viewer to count as controlling")
    viewer.ws.close()
  })

  it("drops input sent before the core's hello, which could otherwise outlive a change of mode", async () => {
    await setScreenMode("control")
    core.holdHello = true
    const viewer = await openViewer()
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "early" }] }))
    viewer.ws.send(JSON.stringify({ type: "ack", seq: 0 }))
    await until(() => core.streams.size === 1, "the core stream")
    core.releaseHello()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "late" }] }))
    await until(() => core.streamMessages.length === 2, "the later input")
    expect(core.streamMessages).toEqual([{ type: "ack", seq: 0 }, { type: "input", events: [{ type: "text", text: "late" }] }])
    viewer.ws.close()
  })

  it("treats a capture the person stopped from the system like Stop, on the viewers' streams", async () => {
    await setScreenMode("control")
    const other = await openViewer()
    const viewer = await openViewer()
    await until(() => [other, viewer].every(({ messages }) => messages.some((message) => message.type === "state")), "both states")
    await postInput({ events: [{ type: "move", x: 0.5, y: 0.5 }] }, agentHeader("agent-3"))
    // The core reports it on one stream; every viewer hears it, with the core's words.
    core.stopStreams(1)
    for (const each of [other, viewer]) await expectToldOff(each, "SCREEN_STOPPED", "The person at this computer stopped the capture")
    await until(() => screenHostState().presence.length === 0, "presence to clear")
    expect(screenHostState()).toEqual({ mode: "off", presence: [], agentActivity: null })
    // Announced at once; the file follows.
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dataDir, "screen.json"), "utf-8"))).toEqual({ mode: "off" }))
  })

  it.each([
    ["a screenshot", () => api("/screenshot", { headers: agentHeader("agent-4") })],
    ["input", () => postInput({ events: [{ type: "text", text: "x" }] }, agentHeader("agent-4"))],
    ["the clipboard", () => api("/clipboard")],
  ])("treats a capture the person stopped from the system like Stop, on %s", async (_what, send) => {
    await setScreenMode("control")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    core.stopped = true
    const answer = await send()
    expect(answer.status).toBe(409)
    const refusal = (await answer.json()) as { code: string; error: string }
    expect(refusal.code).toBe("SCREEN_STOPPED")
    await expectToldOff(viewer, "SCREEN_STOPPED", refusal.error)
    await until(() => screenHostState().presence.length === 0, "presence to clear")
    expect(screenHostState()).toEqual({ mode: "off", presence: [], agentActivity: null })
  })

  it("turns sharing off on SCREEN_STOPPED even where the setting cannot be saved, answers 409, and says so in status", async () => {
    await setScreenMode("control")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
    // A nonempty directory at the file path blocks replacement, writing and unlink on every platform.
    await mkdir(join(dataDir, "blocker", "screen.json", "occupied"), { recursive: true })
    setDataRoot(join(dataDir, "blocker"))
    try {
      core.stopped = true
      const answer = await api("/screenshot")
      expect(answer.status).toBe(409)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_STOPPED" })
      await expectToldOff(viewer, "SCREEN_STOPPED")
      expect(screenHostState().mode).toBe("off")
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]?.[0])).toContain("Could not save that screen sharing is off")
      const status = (await (await api("/status")).json()) as ScreenStatus
      expect(status.reason).toMatch(/off on this computer, but that is not saved yet/)
    } finally {
      setDataRoot(dataDir)
      logged.mockRestore()
    }
    // Saved once the folder is back: the reason goes.
    await screenStoppedBySystem(sharingGeneration())
    expect(JSON.parse(await readFile(join(dataDir, "screen.json"), "utf-8"))).toEqual({ mode: "off" })
    expect(((await (await api("/status")).json()) as ScreenStatus).reason).toBeUndefined()
  })

  it("ignores a stop reported for an earlier sharing session, and a second report", async () => {
    await setScreenMode("view")
    const earlier = sharingGeneration()
    await setScreenMode("off")
    await setScreenMode("control")
    await screenStoppedBySystem(earlier)
    expect(screenHostState().mode).toBe("control")
    const current = sharingGeneration()
    await Promise.all([screenStoppedBySystem(current), screenStoppedBySystem(current)])
    expect(screenHostState().mode).toBe("off")
    expect(JSON.parse(await readFile(join(dataDir, "screen.json"), "utf-8"))).toEqual({ mode: "off" })
  })

  it("keeps sharing on for SCREEN_LOCKED, which is a 409 too", async () => {
    await setScreenMode("view")
    core.locked = true
    const answer = await api("/screenshot")
    expect(answer.status).toBe(409)
    expect(await answer.json()).toMatchObject({ code: "SCREEN_LOCKED" })
    expect(screenHostState().mode).toBe("view")
  })

  it("passes a sleeping display's error on to the viewer and keeps sharing on", async () => {
    await setScreenMode("view")
    core.asleep = true
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "error"), "the error")
    expect(viewer.messages).toContainEqual({ type: "error", code: "SCREEN_DISPLAY_ASLEEP", message: ASLEEP_MESSAGE })
    expect(screenHostState().mode).toBe("view")
    viewer.ws.close()
  })

  it("passes the screenshot's query to the core as sent, for the core to judge", async () => {
    await setScreenMode("view")
    await api("/screenshot?maxWidth=1e3&maxWidth=5&display=d2")
    expect(core.requests.at(-1)?.search).toBe("?maxWidth=1e3&maxWidth=5&display=d2")
  })

  it.each([
    ["a stop from the system", "SCREEN_STOPPED"],
    ["Stop", "SCREEN_DISABLED"],
  ] as const)("tells every viewer the same, and leaves nobody present, when a close runs its handlers at once, as under Bun (%s)", async (_what, code) => {
    await setScreenMode("view")
    const viewers = [await openViewer(), await openViewer(), await openViewer()]
    await until(() => viewers.every(({ messages }) => messages.some((message) => message.type === "state")), "every viewer's state")
    expect(screenHostState().presence).toHaveLength(3)
    const told: ScreenHostState[] = []
    const unsubscribe = onScreenState((state) => told.push(state))
    const postMessage = vi.fn()
    const processWithPort = process as NodeJS.Process & { parentPort?: unknown }
    processWithPort.parentPort = { postMessage }
    const close = WebSocket.prototype.close
    const synchronous = vi.spyOn(WebSocket.prototype, "close").mockImplementation(function (this: WebSocket, ...args: Parameters<WebSocket["close"]>) {
      this.emit("close", args[0] ?? 1005, Buffer.from(String(args[1] ?? "")))
      return close.apply(this, args)
    })
    try {
      if (code === "SCREEN_STOPPED") core.stopStreams(1)
      else expect((await api("/stop", { method: "POST" })).status).toBe(200)
      for (const viewer of viewers) await expectToldOff(viewer, code)
      for (const { messages } of viewers) expect(messages.at(-1)).toEqual({ type: "state", state: { mode: "off", presence: [], agentActivity: null } })
      expect(told.at(-1)).toEqual({ mode: "off", presence: [], agentActivity: null })
      expect(told.filter((state) => state.mode === "off" && state.presence.length > 0)).toEqual([])
      expect(postMessage).toHaveBeenLastCalledWith({ type: "screen-state", state: { mode: "off", presence: [], agentActivity: null } })
      await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dataDir, "screen.json"), "utf-8"))).toEqual({ mode: "off" }))
    } finally {
      synchronous.mockRestore()
      unsubscribe()
      delete processWithPort.parentPort
    }
  })

  it("closes every viewer and forgets agents on Stop", async () => {
    await setScreenMode("control")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    await postInput({ events: [{ type: "move", x: 0.5, y: 0.5 }] }, agentHeader("agent-2"))
    const answer = await api("/stop", { method: "POST" })
    expect(answer.status).toBe(200)
    await expectToldOff(viewer, "SCREEN_DISABLED")
    await until(() => screenHostState().presence.length === 0, "presence to clear")
    expect(screenHostState()).toEqual({ mode: "off", presence: [], agentActivity: null })
  })
})

describe("the core's side of a change of mode", () => {
  const releasesAfter = async (count: number) => {
    await until(() => core.releases().length >= count, `${count} releases`)
    return core.releases()
  }

  it("lets go of everything on every turn to off, and of input on control to view", async () => {
    await putMode("control")
    await putMode("view")
    expect(await releasesAfter(1)).toEqual(["input"])
    await putMode("control")
    expect((await api("/stop", { method: "POST" })).status).toBe(200)
    expect(await releasesAfter(2)).toEqual(["input", "all"])
    // Already off: nothing to let go of.
    await api("/stop", { method: "POST" })
    await putMode("view")
    await putMode("off")
    expect(await releasesAfter(3)).toEqual(["input", "all", "all"])
    await putMode("view")
    core.stopped = true
    expect((await api("/screenshot")).status).toBe(409)
    expect(screenHostState().mode).toBe("off")
    expect(await releasesAfter(4)).toEqual(["input", "all", "all", "all"])
  })

  it("does not wait for the core to let go, and goes off even when it cannot", async () => {
    await setScreenMode("control")
    core.hold.add("POST /v1/screen/release")
    try {
      expect((await api("/stop", { method: "POST" })).status).toBe(200)
      expect(screenHostState().mode).toBe("off")
    } finally {
      core.release()
    }
    await setScreenMode("view")
    core.missing = true
    await setScreenMode("off")
    expect(screenHostState().mode).toBe("off")
  })

  it.each([
    ["the screenshot", ["off"], "SCREEN_DISABLED", "GET /v1/screen/screenshot", "/screenshot"],
    ["the screenshot", ["off", "control"], "SCREEN_DISABLED", "GET /v1/screen/screenshot", "/screenshot"],
    ["the clipboard", ["off"], "SCREEN_DISABLED", "GET /v1/screen/clipboard", "/clipboard"],
    ["the clipboard", ["off", "control"], "SCREEN_DISABLED", "GET /v1/screen/clipboard", "/clipboard"],
    ["the clipboard", ["view"], "SCREEN_VIEW_ONLY", "GET /v1/screen/clipboard", "/clipboard"],
  ] as const)("does not hand over %s read while sharing went %j", async (_what, modes, code, route, path) => {
    await setScreenMode("control")
    core.hold.add(route)
    const reading = api(path, { headers: agentHeader("agent-late") })
    await until(() => core.requests.some((request) => `${request.method} ${request.path}` === route), "the read at the core")
    try {
      for (const mode of modes) await setScreenMode(mode)
    } finally {
      core.hold.clear()
      core.release()
    }
    const answer = await reading
    expect(answer.status).toBe(403)
    expect(await answer.json()).toMatchObject({ code, error: expect.stringContaining("so it is not returned") })
    expect(screenHostState().presence.filter((each) => each.sessionId === "agent-late" && each.control)).toEqual([])
    if (modes[0] === "off") expect(screenHostState().presence).toEqual([])
  })

  describe("while the core is not ready", () => {
    let ready: () => void = () => undefined
    beforeEach(() => {
      hoisted.coreReady = new Promise<void>((resolve) => {
        ready = resolve
      })
    })
    afterEach(() => {
      hoisted.coreReady = null
      ready()
    })

    it.each([
      ["view", "SCREEN_VIEW_ONLY"],
      ["off", "SCREEN_DISABLED"],
    ] as const)("sends nothing let in under control once sharing went %s", async (mode, code) => {
      await setScreenMode("control")
      const input = postInput({ events: [{ type: "text", text: "late" }] }, agentHeader("agent-wait"))
      const write = putClipboard("late", agentHeader("agent-wait"))
      await new Promise((resolve) => setTimeout(resolve, 50))
      await setScreenMode(mode)
      ready()
      for (const answer of [await input, await write]) {
        expect(answer.status).toBe(403)
        expect(await answer.json()).toMatchObject({ code, error: expect.stringContaining("so nothing was done") })
      }
      expect(core.requests.filter((request) => request.path === "/v1/screen/input" || request.path === "/v1/screen/clipboard")).toEqual([])
      expect(screenHostState().presence).toEqual([])
    })

    it("sends nothing from a sharing session that ended, even once sharing is on again", async () => {
      await setScreenMode("control")
      const shot = api("/screenshot", { headers: agentHeader("agent-wait") })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await setScreenMode("off")
      await setScreenMode("control")
      ready()
      expect((await shot).status).toBe(403)
      expect(core.requests.filter((request) => request.path === "/v1/screen/screenshot")).toEqual([])
    })

    it("wakes a display only if sharing is still on once the core is ready", async () => {
      await setScreenMode("view")
      const waking = postWake({}, agentHeader("agent-wait"))
      await new Promise((resolve) => setTimeout(resolve, 50))
      await setScreenMode("off")
      await setScreenMode("view")
      ready()
      const answer = await waking
      expect(answer.status).toBe(403)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_DISABLED", error: expect.stringContaining("so nothing was done") })
      expect(core.requests.filter((request) => request.path === "/v1/screen/wake")).toEqual([])
      expect(screenHostState().presence).toEqual([])
    })

    it("asks the system for permission only if sharing is still on once the core is ready", async () => {
      await setScreenMode("view")
      const asking = api("/permissions", { method: "POST", headers: browser(), body: JSON.stringify({ kind: "capture" }) })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await api("/stop", { method: "POST" })
      ready()
      const answer = await asking
      expect(answer.status).toBe(403)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_DISABLED" })
      expect(core.requests.filter((request) => request.path === "/v1/screen/permissions")).toEqual([])
    })

    it("answers for itself when the core is not running, rather than forward permissions later", async () => {
      await setScreenMode("view")
      // The first wait fails, as a restart that took too long; the core is back by the next.
      hoisted.readiness = [() => Promise.reject(new Error("cogpit-core did not come back within 10000 ms"))]
      const asking = api("/permissions", { method: "POST", headers: browser(), body: JSON.stringify({ kind: "capture" }) })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await api("/stop", { method: "POST" })
      ready()
      const answer = await asking
      expect(answer.status).toBe(503)
      expect(await answer.json()).toMatchObject({ code: "SCREEN_UNAVAILABLE", error: expect.stringContaining("Cogpit core is not running") })
      expect(core.requests.filter((request) => request.path === "/v1/screen/permissions")).toEqual([])
    })

    it("asks for the live displays only if sharing is still on when the status goes out", async () => {
      await setScreenMode("view")
      const status = api("/status")
      await new Promise((resolve) => setTimeout(resolve, 50))
      await setScreenMode("off")
      ready()
      expect((await status).status).toBe(200)
      expect(core.requests.filter((request) => request.path === "/v1/screen/status").map((request) => request.search)).toEqual([""])
    })
  })

  it("holds new work for the core until an earlier release is answered, however long it takes", async () => {
    await setScreenMode("control")
    // Past the time a request may take: a release still counts until the core answers it.
    __setScreenCoreTimeoutForTest(100)
    core.hold.add("POST /v1/screen/release")
    try {
      await api("/stop", { method: "POST" })
      await setScreenMode("view")
      const shot = api("/screenshot")
      const permissions = api("/permissions", { method: "POST", headers: browser(), body: JSON.stringify({ kind: "capture" }) })
      const waking = postWake()
      const viewer = await openViewer()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(core.requests.filter((request) => request.path !== "/v1/screen/release")).toEqual([])
      expect(core.streamQueries).toEqual([])
      core.hold.clear()
      core.release()
      expect((await shot).status).toBe(200)
      expect((await permissions).status).toBe(200)
      expect((await waking).status).toBe(204)
      await until(() => core.streamQueries.length === 1, "the stream at the core")
      viewer.ws.close()
    } finally {
      __setScreenCoreTimeoutForTest()
      core.hold.clear()
      core.release()
    }
  })

  it("sends work that waited behind a release to the core running once it is answered", async () => {
    const replacement = new FakeScreenCore()
    await replacement.start()
    const first = hoisted.endpoint
    try {
      await setScreenMode("control")
      core.hold.add("POST /v1/screen/release")
      await api("/stop", { method: "POST" })
      await setScreenMode("view")
      const shot = api("/screenshot")
      const viewer = await openViewer()
      await new Promise((resolve) => setTimeout(resolve, 50))
      // The core is replaced while the release is held; its connection ends with it.
      hoisted.endpoint = replacement.endpoint
      core.hold.clear()
      core.release()
      expect((await shot).status).toBe(200)
      await until(() => replacement.streamQueries.length === 1, "the stream at the new core")
      expect(replacement.requests.map((request) => request.path)).toEqual(["/v1/screen/screenshot"])
      expect(core.requests.map((request) => request.path)).toEqual(["/v1/screen/release"])
      expect(core.streamQueries).toEqual([])
      viewer.ws.close()
    } finally {
      hoisted.endpoint = first
      core.hold.clear()
      core.release()
      await replacement.stop()
    }
  })

  it("closes a viewer whose wait for the core failed, rather than connect it later", async () => {
    await setScreenMode("control")
    hoisted.readiness = [() => Promise.reject(new Error("cogpit-core did not come back within 10000 ms"))]
    const viewer = await openViewer()
    expect(await viewer.closed).toEqual({ code: 1011, reason: "Cogpit core is not running" })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(core.streamQueries).toEqual([])
  })

  it("drops a viewer's input while the core is still letting go of earlier control", async () => {
    await setScreenMode("control")
    const viewer = await openViewer()
    await until(() => viewer.messages.some((message) => message.type === "state"), "the state")
    core.hold.add("POST /v1/screen/release")
    try {
      await setScreenMode("view")
      await setScreenMode("control")
      viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "early" }] }))
      viewer.ws.send(JSON.stringify({ type: "ack", seq: 7 }))
      await until(() => core.streamMessages.length === 1, "the ack")
      expect(core.streamMessages).toEqual([{ type: "ack", seq: 7 }])
    } finally {
      core.hold.clear()
      core.release()
    }
    await until(() => core.releases().length === 1, "the release")
    await new Promise((resolve) => setTimeout(resolve, 20))
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "now" }] }))
    await until(() => core.streamMessages.length === 2, "the input")
    expect(core.streamMessages[1]).toEqual({ type: "input", events: [{ type: "text", text: "now" }] })
    viewer.ws.close()
  })

  it("says an action the core did not answer in time may still be running, not that the core is down", async () => {
    await setScreenMode("control")
    __setScreenCoreTimeoutForTest(100)
    core.hold.add("POST /v1/screen/input")
    try {
      const answer = await postInput({ events: [{ type: "click", x: 0.5, y: 0.5 }] })
      expect(answer.status).toBe(504)
      const { error } = await answer.json() as { error: string }
      expect(error).toContain("may still be running")
      expect(error).toContain("Take a screenshot")
      expect(error).not.toContain("not running")
      // The input went out and may be typing: whoever sent it counts as controlling.
      expect(screenHostState().presence).toEqual([expect.objectContaining({ label: "this computer", control: true })])
      expect(screenHostState().agentActivity).toBeNull()
    } finally {
      __setScreenCoreTimeoutForTest()
      core.release()
    }
  })

  it("asks the core for the displays as requests find them only while sharing is on", async () => {
    // A portal after a restart or a release keeps no layout until it is asked to find one.
    core.displaysOnlyLive = true
    const status = async () => {
      const answer = await (await api("/status")).json() as ScreenStatus
      return { displays: answer.displays.length, search: core.requests.filter((request) => request.path === "/v1/screen/status").at(-1)!.search }
    }
    expect(await status()).toEqual({ displays: 0, search: "" })
    for (const mode of ["view", "control"] as const) {
      await setScreenMode(mode)
      expect(await status()).toEqual({ displays: FAKE_STATUS.displays.length, search: "?live=1" })
    }
    await setScreenMode("off")
    expect(await status()).toEqual({ displays: 0, search: "" })
  })
})

describe("screen socket keepalive", () => {
  it("drops a viewer that stops answering pings, and its presence with it, and keeps one that answers", async () => {
    const manager = new ScreenSocketManager(50)
    const wss = new WebSocketServer({ noServer: true })
    const pingServer = createServer()
    pingServer.on("upgrade", (req: IncomingMessage, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => manager.socketFor(req).handleConnection(ws))
    })
    await new Promise<void>((resolve) => pingServer.listen(0, "127.0.0.1", resolve))
    const url = `ws://127.0.0.1:${(pingServer.address() as AddressInfo).port}/__screen`
    const connect = async (autoPong: boolean) => {
      const ws = new WebSocket(url, { autoPong })
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()))
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve())
        ws.once("error", reject)
      })
      return { ws, closed }
    }
    try {
      await setScreenMode("view")
      const answering = await connect(true)
      const silent = await connect(false)
      await until(() => screenHostState().presence.length === 2, "both viewers")
      await silent.closed
      await until(() => screenHostState().presence.length === 1, "the silent viewer to leave")
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(answering.ws.readyState).toBe(WebSocket.OPEN)
      answering.ws.close()
      await answering.closed
    } finally {
      manager.cleanup()
      wss.close()
      await new Promise<void>((resolve) => pingServer.close(() => resolve()))
    }
  })
})
