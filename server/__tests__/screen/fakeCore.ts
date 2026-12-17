import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"

import type { ScreenCoreStatus } from "../../../shared/screen/types"
import { CORE_SECRET_HEADER } from "../../core/protocol"
import type { CoreEndpoint } from "../../core/supervisor"

export const FAKE_STATUS: ScreenCoreStatus = {
  platform: "linux",
  backend: "fake",
  available: true,
  displays: [
    { id: "d1", name: "Built-in", x: 0, y: 0, width: 1280, height: 800, scale: 1, primary: true },
    { id: "d2", name: "External", x: 1280, y: 0, width: 3136, height: 1764, scale: 2, primary: false },
  ],
  permissions: { capture: "granted", input: "granted" },
  clipboard: true,
}

export const ASLEEP_MESSAGE = "The display d1 is switched off to save power; it can be shown again once it wakes up"

export interface FakeCoreRequest {
  method: string
  path: string
  /** The query string as it arrived. */
  search: string
  query: URLSearchParams
  body: unknown
}

/** A stand-in for cogpit-core's `/v1/screen` routes and stream, recording what reaches it. */
export class FakeScreenCore {
  readonly requests: FakeCoreRequest[] = []
  /** Text messages each stream received, by socket. */
  readonly streamMessages: unknown[] = []
  /** Text frames that were not JSON, and binary frames. */
  streamOther = 0
  readonly streams = new Set<WebSocket>()
  streamQueries: URLSearchParams[] = []
  clipboard = "remote text"
  skydive = "ready"
  missing = false
  /** The person stopped the capture from the system: captures and input answer 409 SCREEN_STOPPED. */
  stopped = false
  /** The desktop is locked: captures and input answer 409 SCREEN_LOCKED. */
  locked = false
  /** The displays are off to save power: screenshots and streams answer SCREEN_DISPLAY_ASLEEP until `POST /wake`. */
  asleep = false
  /** Requests to these routes ("POST /v1/screen/input") wait for `release` before they are answered. */
  readonly hold = new Set<string>()
  private held: (() => void)[] = []
  /**
   * A portal after a restart or a release: `/status` lists the displays only
   * when asked for `live=1`, the way requests find them.
   */
  displaysOnlyLive = false
  /** Streams wait for `releaseHello` before saying hello. */
  holdHello = false
  private heldHellos: (() => void)[] = []
  private server!: Server
  private wss!: WebSocketServer
  endpoint!: CoreEndpoint

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.answer(req, res))
    this.wss = new WebSocketServer({ noServer: true })
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://core")
      if (url.pathname !== "/v1/screen/stream" || req.headers[CORE_SECRET_HEADER] !== "secret") {
        socket.destroy()
        return
      }
      this.streamQueries.push(url.searchParams)
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.streams.add(ws)
        ws.on("close", () => this.streams.delete(ws))
        ws.on("message", (data, isBinary) => {
          try {
            if (isBinary) throw new Error("binary")
            this.streamMessages.push(JSON.parse(data.toString()))
          } catch {
            this.streamOther++
          }
        })
        const hello = () => {
          ws.send(JSON.stringify({ type: "hello", status: FAKE_STATUS }))
          if (this.asleep) ws.send(JSON.stringify({ type: "error", code: "SCREEN_DISPLAY_ASLEEP", message: ASLEEP_MESSAGE }))
          else ws.send(Buffer.from([0, 0, 0, 2, 123, 125]), { binary: true })
        }
        if (this.holdHello) this.heldHellos.push(hello)
        else hello()
      })
    })
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve))
    const port = (this.server.address() as AddressInfo).port
    this.endpoint = { port, secret: "secret", version: "test", pid: process.pid, origin: `http://127.0.0.1:${port}` }
  }

  async stop(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  /** What the core does when the person stops the capture from the system, on one stream or all of them. */
  stopStreams(count = Infinity): void {
    for (const ws of [...this.streams].slice(0, count)) {
      ws.send(JSON.stringify({ type: "error", code: "SCREEN_STOPPED", message: "The person at this computer stopped the capture" }))
      ws.close(1000)
    }
  }

  release(): void {
    for (const request of this.held.splice(0)) request()
  }

  /** The scopes `POST /v1/screen/release` was asked for, in order. */
  releases(): string[] {
    return this.requests.filter((request) => request.path === "/v1/screen/release").map((request) => (request.body as { scope: string }).scope)
  }

  releaseHello(): void {
    for (const hello of this.heldHellos.splice(0)) hello()
  }

  reset(): void {
    this.holdHello = false
    this.releaseHello()
    this.hold.clear()
    this.release()
    this.displaysOnlyLive = false
    this.requests.length = 0
    this.streamMessages.length = 0
    this.streamQueries = []
    this.streamOther = 0
    this.skydive = "ready"
    this.missing = false
    this.stopped = false
    this.locked = false
    this.asleep = false
  }

  private async answer(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const url = new URL(req.url ?? "/", "http://core")
    const text = Buffer.concat(chunks).toString("utf-8")
    // Kept here as well: reset() clears `requests`, and a held input reads its body after it.
    const body: unknown = text ? JSON.parse(text) : undefined
    this.requests.push({ method: req.method ?? "", path: url.pathname, search: url.search, query: url.searchParams, body })
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(value))
    }
    if (req.headers[CORE_SECRET_HEADER] !== "secret") return json(401, { error: "secret" })
    if (this.missing) return json(404, { error: "Not found" })
    const route = `${req.method} ${url.pathname}`
    if (this.hold.has(route)) await new Promise<void>((resolve) => this.held.push(resolve))
    if (this.stopped && /^(GET \/v1\/screen\/screenshot|POST \/v1\/screen\/input|GET \/v1\/screen\/clipboard|PUT \/v1\/screen\/clipboard)$/.test(route)) {
      return json(409, { error: "The person at this computer stopped the capture", code: "SCREEN_STOPPED" })
    }
    if (this.locked && route === "GET /v1/screen/screenshot") return json(409, { error: "The screen is locked", code: "SCREEN_LOCKED" })
    if (this.asleep && route === "GET /v1/screen/screenshot") return json(409, { error: ASLEEP_MESSAGE, code: "SCREEN_DISPLAY_ASLEEP" })
    switch (route) {
      case "GET /v1/screen/status":
        if (this.displaysOnlyLive && url.searchParams.get("live") !== "1") return json(200, { ...FAKE_STATUS, displays: [] })
        return json(200, FAKE_STATUS)
      case "POST /v1/screen/permissions":
        return json(200, FAKE_STATUS)
      case "POST /v1/screen/release": {
        const scope = (body as { scope?: unknown } | undefined)?.scope
        if (scope !== "all" && scope !== "input") return json(400, { error: "scope must be all or input", code: "INVALID_REQUEST" })
        res.writeHead(204)
        return void res.end()
      }
      case "GET /v1/screen/screenshot": {
        const max = Number(url.searchParams.get("maxWidth") ?? 1920)
        const display = FAKE_STATUS.displays.find((candidate) => candidate.id === (url.searchParams.get("display") ?? "d1"))
        if (!display) return json(404, { error: "No such display", code: "SCREEN_DISPLAY_NOT_FOUND" })
        const scale = Math.min(1, max / display.width, max / display.height)
        res.writeHead(200, {
          "content-type": url.searchParams.get("format") === "png" ? "image/png" : "image/jpeg",
          "x-screen-display": display.id,
          "x-screen-width": String(Math.round(display.width * scale)),
          "x-screen-height": String(Math.round(display.height * scale)),
          "x-screen-source-width": String(display.width),
          "x-screen-source-height": String(display.height),
        })
        return void res.end(Buffer.from("fake-image"))
      }
      case "POST /v1/screen/skydive": {
        const { action } = body as { action: string }
        if (action === "send" && this.skydive === "ready") this.skydive = "working"
        return json(200, { status: this.skydive })
      }
      case "POST /v1/screen/wake": {
        const display = (body as { display?: unknown } | undefined)?.display
        if (display !== undefined && !FAKE_STATUS.displays.some((candidate) => candidate.id === display)) {
          return json(404, { error: "No such display", code: "SCREEN_DISPLAY_NOT_FOUND" })
        }
        this.asleep = false
        res.writeHead(204)
        return void res.end()
      }
      case "POST /v1/screen/input": {
        const events = (body as { events?: { code?: string; keys?: string[] }[] }).events ?? []
        if (events.some((event) => event.code === "Bogus" || event.keys?.includes("Bogus"))) return json(400, { error: "Unknown key code Bogus", code: "INVALID_REQUEST" })
        res.writeHead(204)
        return void res.end()
      }
      case "GET /v1/screen/clipboard":
        return json(200, { text: this.clipboard })
      case "PUT /v1/screen/clipboard":
        this.clipboard = (body as { text: string }).text
        return json(200, { text: this.clipboard })
      default:
        return json(404, { error: "Not found" })
    }
  }
}
