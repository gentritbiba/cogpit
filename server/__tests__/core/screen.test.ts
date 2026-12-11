// @vitest-environment node
/**
 * The one suite that boots the real core on the fake screen backend. Tests
 * that need a fake screen behind a real core belong in this file, so the
 * sharded suite boots no extra cores.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import express from "express"
import { WebSocket } from "ws"

import { CORE_SECRET_HEADER } from "../../core/protocol"
import { startCore, type CoreEndpoint, type CoreLease, whenCoreReady } from "../../core/supervisor"

import { getDataRoot, setDataRoot } from "../../config"
import { PERSONAL_EDITION } from "../../edition"
import { registerScreenRoutes } from "../../routes/screen"
import { __resetScreenServiceForTest } from "../../screen/service"
import { __resetScreenSettingsForTest } from "../../screen/settings"
import { __resetScreenStateForTest, screenHostState, setScreenMode } from "../../screen/state"
import { authMiddleware, bodySizeLimit } from "../../security"
import { screenCommand } from "../../sessionCli/screen"
import { attachSocketTransports, type SocketTransports } from "../../socketTransports"
import { SCREEN_ACTOR_HEADER, type ScreenCoreStatus, type ScreenFrameHeader, type ScreenServerMessage } from "../../../shared/screen/types"

let lease: CoreLease
let core: CoreEndpoint
let dataDir: string

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cogpit-screen-core-"))
  lease = await startCore({ dataDir, screenBackend: "fake" })
  core = await whenCoreReady()
})

afterAll(async () => {
  await lease.release()
  await rm(dataDir, { recursive: true, force: true })
})

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${core.origin}/v1/screen${path}`, {
    ...init,
    headers: { [CORE_SECRET_HEADER]: core.secret, "content-type": "application/json", ...init.headers },
  })
}

describe("the core on the fake screen backend", () => {
  it("reports the fake's displays in the shared status shape", async () => {
    const response = await call("/status")
    expect(response.status).toBe(200)
    const status = await response.json() as ScreenCoreStatus
    expect(status).toMatchObject({
      backend: "fake",
      available: true,
      permissions: { capture: "granted", input: "granted" },
      clipboard: true,
    })
    expect(status.displays.map((display) => [display.id, display.width, display.height, display.primary]))
      .toEqual([["fake-1", 1280, 800, true], ["fake-2", 1920, 1080, false]])
  })

  it("expands input and records it", async () => {
    const input = await call("/input", {
      method: "POST",
      body: JSON.stringify({ display: "fake-2", events: [{ type: "click", x: 0.25, y: 0.5 }] }),
    })
    expect(input.status).toBe(204)
    const events = await (await call("/fake/events")).json() as Array<{ display: string; event: { type: string } }>
    expect(events.map(({ display, event }) => `${display} ${event.type}`))
      .toEqual(["fake-2 move", "fake-2 button", "fake-2 button"])

    const refused = await call("/input", { method: "POST", body: JSON.stringify({ events: [{ type: "key", code: "Hyper", action: "down" }] }) })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: "INVALID_REQUEST" })
  })

  it("answers a screenshot fitted to the requested size", async () => {
    const response = await call("/screenshot?maxWidth=640")
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/jpeg")
    expect(response.headers.get("x-screen-display")).toBe("fake-1")
    expect([response.headers.get("x-screen-width"), response.headers.get("x-screen-height")]).toEqual(["640", "400"])
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8])
  })
})

// ── The server's screen routes, socket and CLI in front of the real core ────

describe("the server's screen in front of the core", () => {
  let server: Server
  let transports: SocketTransports
  let origin: string
  const previousDataRoot = getDataRoot()
  /** os.homedir() reads HOME, and USERPROFILE on Windows. */
  const homeVariables = ["HOME", "USERPROFILE"] as const
  const previousHome = homeVariables.map((name) => process.env[name])

  beforeAll(async () => {
    setDataRoot(dataDir)
    for (const name of homeVariables) process.env[name] = dataDir
    __resetScreenSettingsForTest()
    __resetScreenServiceForTest()
    __resetScreenStateForTest()
    const app = express()
    app.use(bodySizeLimit)
    app.use(authMiddleware)
    registerScreenRoutes((path, handler) => app.use(path, handler))
    server = createServer(app)
    transports = attachSocketTransports(server)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    origin = `127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    try {
      await setScreenMode("off")
      await transports.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    } finally {
      setDataRoot(previousDataRoot)
      homeVariables.forEach((name, index) => {
        if (previousHome[index] === undefined) delete process.env[name]
        else process.env[name] = previousHome[index]
      })
    }
  })

  const fakeEvents = async () => (await (await call("/fake/events")).json()) as Array<{ display: string; event: Record<string, unknown> }>
  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 10_000
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const cli = async (...argv: string[]) => JSON.parse((await screenCommand({
    argv: ["screen", ...argv],
    cwd: dataDir,
    invocationId: "i",
    scope: "local",
    admin: true,
    visible: PERSONAL_EDITION.access.visibilityFor({} as never),
    callerSessionId: "agent-real",
  }, argv)).stdout) as Record<string, unknown>

  it("serves the status with the host state, and refuses a screenshot while sharing is off", async () => {
    const status = await (await fetch(`http://${origin}/api/screen/status`)).json() as Record<string, unknown>
    expect(status).toMatchObject({ backend: "fake", available: true, mode: "off", presence: [] })
    const shot = await fetch(`http://${origin}/api/screen/screenshot`)
    expect(shot.status).toBe(403)
  })

  it("lets an agent take a screenshot and act in its pixels", async () => {
    await setScreenMode("control")
    const shot = await cli("shot", "--display", "fake-2")
    expect(shot).toMatchObject({ width: 1568, height: 882, display: "fake-2" })
    expect(String(shot.path).startsWith(join(dataDir, ".cogpit", "screen", "shots"))).toBe(true)
    expect([...(await readFile(String(shot.path))).subarray(0, 2)]).toEqual([0xff, 0xd8])

    const before = (await fakeEvents()).length
    await cli("click", "784", "441", "--display", "fake-2")
    await cli("key", "ctrl+c")
    await cli("type", "hi")
    const events = (await fakeEvents()).slice(before)
    expect(events[0]).toMatchObject({ display: "fake-2", event: { type: "move", x: 0.5, y: 0.5 } })
    expect(events.map(({ event }) => event.type)).toEqual(["move", "button", "button", "key", "key", "key", "key", "text"])
    expect(events.filter(({ event }) => event.type === "key").map(({ event }) => `${event.code} ${event.action}`))
      .toEqual(["ControlLeft down", "KeyC down", "KeyC up", "ControlLeft up"])
    expect(screenHostState().presence).toEqual([expect.objectContaining({ kind: "agent", sessionId: "agent-real", control: true })])
    expect(screenHostState().agentActivity).toMatchObject({ summary: "Typed 2 characters" })
  })

  it("round-trips the clipboard and passes the core's own refusals through", async () => {
    await setScreenMode("control")
    // An empty clipboard is null from the core, "" from the CLI.
    expect(await (await fetch(`http://${origin}/api/screen/clipboard`)).json()).toEqual({ text: null })
    expect(await cli("clipboard")).toEqual({ text: "" })
    await cli("clipboard", "set", "from the agent")
    expect(await cli("clipboard")).toEqual({ text: "from the agent" })
    const refused = await fetch(`http://${origin}/api/screen/input`, {
      method: "POST",
      headers: { "content-type": "application/json", [SCREEN_ACTOR_HEADER]: JSON.stringify({ sessionId: "hub-agent", device: "hub" }) },
      body: JSON.stringify({ events: [{ type: "key", code: "Hyper", action: "down" }] }),
    })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: "INVALID_REQUEST" })
  })

  it("streams frames on /__screen, keeps input out in view mode and lets it in under control", async () => {
    await setScreenMode("view")
    const ws = new WebSocket(`ws://${origin}/__screen?display=fake-1&maxWidth=640`)
    const messages: ScreenServerMessage[] = []
    const frames: ScreenFrameHeader[] = []
    ws.on("message", (data, isBinary) => {
      const buffer = data as Buffer
      if (!isBinary) return void messages.push(JSON.parse(buffer.toString()) as ScreenServerMessage)
      const length = buffer.readUInt32BE(0)
      const header = JSON.parse(buffer.subarray(4, 4 + length).toString()) as ScreenFrameHeader
      frames.push(header)
      ws.send(JSON.stringify({ type: "ack", seq: header.seq }))
    })
    await until(() => frames.length > 0 && messages.some((message) => message.type === "state"), "a frame and the state")
    expect(messages[0]).toMatchObject({ type: "hello", status: { backend: "fake" } })
    expect(frames[0]).toMatchObject({ type: "frame", display: "fake-1", width: 640, height: 400, sourceWidth: 1280, sourceHeight: 800 })

    const before = (await fakeEvents()).length
    ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "nope" }] }))
    await until(() => messages.some((message) => message.type === "error" && message.code === "SCREEN_VIEW_ONLY"), "the view-only error")
    expect((await fakeEvents()).length).toBe(before)

    await setScreenMode("control")
    ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "yes" }] }))
    await until(() => screenHostState().presence.some((person) => person.kind === "person" && person.control), "control")
    const deadline = Date.now() + 10_000
    let added: Array<{ event: Record<string, unknown> }> = []
    while (Date.now() < deadline && added.length === 0) {
      added = (await fakeEvents()).slice(before)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(added).toEqual([expect.objectContaining({ event: { type: "text", text: "yes" } })])

    const closed = new Promise<number>((resolve) => ws.once("close", resolve))
    await fetch(`http://${origin}/api/screen/stop`, { method: "POST" })
    expect(await closed).toBe(1008)
  })

  it("turns sharing off when the person stops the core's capture, telling every viewer the same way", async () => {
    await setScreenMode("view")
    const viewer = (display: string) => {
      const ws = new WebSocket(`ws://${origin}/__screen?display=${display}`)
      const messages: ScreenServerMessage[] = []
      let frames = 0
      ws.on("message", (data, isBinary) => {
        const buffer = data as Buffer
        if (!isBinary) return void messages.push(JSON.parse(buffer.toString()) as ScreenServerMessage)
        frames += 1
        const header = JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32BE(0)).toString()) as ScreenFrameHeader
        ws.send(JSON.stringify({ type: "ack", seq: header.seq }))
      })
      const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })))
      return { messages, closed, frames: () => frames }
    }
    // Two viewers of the display the person stops, and one of the other display, which the core leaves running.
    const viewers = [viewer("fake-1"), viewer("fake-1"), viewer("fake-2")]
    await until(() => viewers.every((each) => each.frames() > 0), "a frame on every viewer")
    await cli("shot", "--display", "fake-2")
    expect(screenHostState().presence.filter((each) => each.kind === "agent")).toHaveLength(1)

    expect((await call("/fake/stop?display=fake-1", { method: "POST" })).status).toBe(204)
    for (const each of viewers) {
      expect(await each.closed).toEqual({ code: 1008, reason: "Screen sharing was turned off" })
      expect(each.messages.slice(-2)).toEqual([
        { type: "error", code: "SCREEN_STOPPED", message: "The person at this computer stopped the capture" },
        { type: "state", state: expect.objectContaining({ mode: "off", agentActivity: null }) },
      ])
    }
    await until(() => screenHostState().presence.length === 0, "presence to clear")
    expect(screenHostState()).toEqual({ mode: "off", presence: [], agentActivity: null })
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dataDir, "screen.json"), "utf-8"))).toEqual({ mode: "off" }))
  })
})
