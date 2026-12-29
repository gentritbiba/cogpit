// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import http, { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import type * as Https from "node:https"
import { connect, type AddressInfo, type Socket } from "node:net"
import { connect as connectTls, type TLSSocket } from "node:tls"
import { mkdtemp, rm } from "node:fs/promises"
import { networkInterfaces, tmpdir, type NetworkInterfaceInfo } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { WebSocket, WebSocketServer } from "ws"
import { attachDirectAccess, directAccess } from "../../directAccess"
import { createHubProxyHandler, handleHubUpgrade } from "../../hub/proxy"
import { invalidateDeviceConnections } from "../../hub/connection-invalidation"
import { addDevice, initDeviceRegistry, type HubDevice } from "../../hub/registry"

/**
 * One real server stands for the device. The hub knows it as TUNNEL, whose TLS
 * a public proxy would end, so requests to that name go to the server's plain
 * side; requests to LAN are real TLS against the certificate it made.
 */
const TUNNEL = "device.example"
const LAN = "192.168.50.7"
const route = vi.hoisted(() => ({ port: 0, lanPort: 0 }))

vi.mock("node:https", async (importOriginal) => {
  const real = await importOriginal<typeof Https>()
  const request = (options: Https.RequestOptions, onResponse?: (res: IncomingMessage) => void) => options.hostname === TUNNEL
    ? httpRequest({ ...options, agent: false, hostname: "127.0.0.1", port: route.port, headers: { ...options.headers, "x-forwarded-for": "203.0.113.8" } }, onResponse)
    : real.request({ ...options, hostname: "127.0.0.1", port: route.lanPort }, onResponse)
  return { ...real, request }
})
vi.mock("node:os", async (importOriginal) => ({ ...await importOriginal<object>(), networkInterfaces: vi.fn() }))
vi.mock("../../config", () => ({ getConfig: vi.fn() }))

/** The test's real sockets run over loopback, so its address stands for the hub's own on the shared network. */
function onNetwork(addresses: string[], shared = true): void {
  vi.mocked(networkInterfaces).mockReturnValue({
    ...(shared && { lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" } as NetworkInterfaceInfo] }),
    en0: addresses.map((address) => ({ family: "IPv4", internal: false, address }) as NetworkInterfaceInfo),
  })
}

interface Seen { method: string; url: string; direct: boolean; headers: http.IncomingHttpHeaders }

let dir: string
let device: HubDevice
let server: http.Server
let hub: http.Server
let dropSilent: () => void
let seen: Seen[]
let announced: () => ReturnType<typeof directAccess>
let respond: (req: IncomingMessage, res: ServerResponse) => void
const isDirect = (req: IncomingMessage) => req.headers["x-forwarded-for"] === undefined

const listen = (target: http.Server, host = "127.0.0.1") =>
  new Promise<number>((resolve) => target.listen(0, host, () => resolve((target.address() as AddressInfo).port)))

function call(path: string, options: http.RequestOptions = {}, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: (hub.address() as AddressInfo).port, path: `/hub/${device.id}${path}`, agent: false,
      ...options, headers: { "x-cogpit-client": "1", ...options.headers },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("error", reject)
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

const cameDirect = async () => {
  await call("/api/where")
  return seen.at(-1)!.direct
}
const untilDirect = () => vi.waitFor(async () => expect(await cameDirect()).toBe(true), { timeout: 5_000, interval: 20 })

beforeEach(async () => {
  onNetwork([LAN])
  seen = []
  announced = directAccess
  respond = (_req, res) => res.end("ok")
  server = http.createServer((req, res) => {
    if (req.url === "/api/auth/verify") return void res.end(JSON.stringify({ valid: true, token: "tok" }))
    if (req.url === "/api/hello") return void res.end(JSON.stringify({ app: "cogpit" }))
    if (req.url === "/api/network-info") {
      return void res.end(JSON.stringify({ enabled: true, ...(req.headers.authorization === "Bearer tok" && { direct: announced() }) }))
    }
    seen.push({ method: req.method!, url: req.url!, direct: isDirect(req), headers: req.headers })
    req.resume().on("end", () => respond(req, res))
  })
  dropSilent = attachDirectAccess(server)
  route.port = route.lanPort = await listen(server, "0.0.0.0")
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    expect(url).toBe(`https://${TUNNEL}:443/api/auth/verify`)
    return new Promise((resolve) => httpRequest({ port: route.port, path: "/api/auth/verify", method: init.method, agent: false }, async (res) => {
      const chunks: Buffer[] = []
      for await (const chunk of res) chunks.push(chunk as Buffer)
      resolve(new Response(Buffer.concat(chunks)))
    }).end())
  })
  dir = await mkdtemp(join(tmpdir(), "direct-link-"))
  await initDeviceRegistry(dir)
  device = await addDevice({ name: "PC", host: TUNNEL, tls: true, auth: "password", password: "pw" })
  const handler = createHubProxyHandler()
  hub = http.createServer((req, res) => {
    req.url = req.url!.slice("/hub".length)
    handler(req, res, () => res.writeHead(404).end())
  })
  hub.on("upgrade", (req, socket, head) => handleHubUpgrade(req, socket, head))
  await listen(hub)
})

afterEach(async () => {
  invalidateDeviceConnections(device.id)
  dropSilent()
  for (const target of [hub, server]) {
    target.closeAllConnections()
    await new Promise((resolve) => target.close(resolve))
  }
  await rm(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe("a tunnelled device on the hub's own network", () => {
  it("answers over the tunnel until it is found, then directly", async () => {
    expect(await cameDirect()).toBe(false)
    await untilDirect()
    expect(seen.at(-1)!.headers.authorization).toBe("Bearer tok")
    await call("/api/thing", { method: "POST" }, "{}")
    expect(seen.at(-1)).toMatchObject({ method: "POST", direct: true })
  })

  it("goes back to the tunnel when the direct route stops opening, for writes too", async () => {
    await untilDirect()
    const closed = http.createServer()
    const unused = await listen(closed)
    await new Promise((resolve) => closed.close(resolve))
    route.lanPort = unused
    seen = []
    expect((await call("/api/thing", { method: "POST" }, "{}")).status).toBe(200)
    expect(seen).toMatchObject([{ method: "POST", direct: false }])
    expect(await cameDirect()).toBe(false)
  })

  it("does not repeat a write the device may have taken, and sends the next one over the tunnel", async () => {
    await untilDirect()
    seen = []
    respond = (req) => req.socket.destroy()
    expect((await call("/api/thing", { method: "POST" }, "{}")).status).toBe(502)
    expect(seen).toHaveLength(1)
    respond = (_req, res) => res.end("ok")
    expect((await call("/api/thing", { method: "POST" }, "{}")).status).toBe(200)
    expect(seen.map(({ direct }) => direct)).toEqual([true, false])
  })

  it("repeats a read over the tunnel when the direct route drops it", async () => {
    await untilDirect()
    seen = []
    respond = (req, res) => { if (isDirect(req)) req.socket.destroy(); else res.end("ok") }
    expect((await call("/api/thing")).status).toBe(200)
    expect(seen.at(-1)!.direct).toBe(false)
  })

  it("never sends the token to a machine without the device's key", async () => {
    const impostor = http.createServer((req, res) => {
      impostorSaw.push(req.headers.authorization)
      res.end(JSON.stringify({ app: "cogpit" }))
    })
    const impostorSaw: (string | undefined)[] = []
    const genuine = directAccess()!
    const drop = attachDirectAccess(impostor)
    route.lanPort = await listen(impostor)
    // The device keeps announcing its own certificate.
    const announce = vi.fn(() => genuine)
    announced = announce
    await call("/api/where")
    await vi.waitFor(() => expect(announce).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await cameDirect()).toBe(false)
    expect(impostorSaw).toEqual([])
    drop()
    impostor.closeAllConnections()
    await new Promise((resolve) => impostor.close(resolve))
  })

  it("trusts only the device's certificate, even with verification turned off for the process", async () => {
    await untilDirect()
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0")
    const impostorSaw: string[] = []
    const impostor = http.createServer((req, res) => { impostorSaw.push(req.url!); res.end("mine") })
    const drop = attachDirectAccess(impostor)
    route.lanPort = await listen(impostor)
    expect((await call("/api/thing", { method: "POST" }, "secret")).body.toString()).toBe("ok")
    expect(seen.at(-1)).toMatchObject({ method: "POST", direct: false })
    expect(await cameDirect()).toBe(false)
    expect(impostorSaw).toEqual([])
    vi.unstubAllEnvs()
    drop()
    impostor.closeAllConnections()
    await new Promise((resolve) => impostor.close(resolve))
  })

  it("still falls back when the direct route dies after an expired token", async () => {
    await untilDirect()
    respond = (req, res) => {
      if (!isDirect(req)) return void res.end("ok")
      route.lanPort = 1
      res.writeHead(401).end()
    }
    expect((await call("/api/thing", { method: "POST" }, "{}")).status).toBe(200)
    expect(seen.at(-1)).toMatchObject({ method: "POST", direct: false })
  })

  it("answers a socket once when its connection resets after an expired token", async () => {
    await untilDirect()
    let upgrades = 0
    const sockets: Socket[] = []
    server.on("upgrade", (_req: IncomingMessage, socket: Socket) => {
      sockets.push(socket)
      upgrades += 1
      if (upgrades > 1) return void socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n")
      socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 5\r\n\r\n", () => setTimeout(() => ((socket as TLSSocket & { _parent: Socket })._parent ?? socket).resetAndDestroy(), 5))
    })
    const client = connect((hub.address() as AddressInfo).port, "127.0.0.1")
    let received = ""
    client.on("data", (chunk) => { received += String(chunk) })
    client.write(`GET /hub/${device.id}/__pty HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n`)
    await vi.waitFor(() => expect(received).toContain("101"))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(received.match(/HTTP\/1.1 101/g)).toHaveLength(1)
    expect(upgrades).toBe(2)
    for (const socket of [client, ...sockets]) socket.destroy()
  })

  it("keeps its streams when another interface appears", async () => {
    await untilDirect()
    respond = (req, res) => { if (req.url === "/api/stream") res.write("data: 1\n\n"); else res.end("ok") }
    let ended = false
    const stream = call("/api/stream").catch(() => { ended = true })
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ url: "/api/stream", direct: true }))
    onNetwork([LAN, "172.18.0.1"])
    expect(await cameDirect()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(ended).toBe(false)
    invalidateDeviceConnections(device.id)
    await stream
  })

  it("leaves the direct route, and ends its streams, when the hub changes network", async () => {
    await untilDirect()
    respond = (req, res) => { if (req.url === "/api/stream") res.write("data: 1\n\n"); else res.end("ok") }
    const ended = call("/api/stream").catch(() => "ended")
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ url: "/api/stream", direct: true }))
    onNetwork(["10.9.0.4"], false)
    expect(await cameDirect()).toBe(false)
    expect(await ended).toBe("ended")
  })

  it("opens live sockets directly, and over the tunnel when that fails", async () => {
    const wss = new WebSocketServer({ server })
    wss.on("connection", (ws, req) => ws.send(isDirect(req) ? "direct" : "tunnel"))
    const open = () => new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${(hub.address() as AddressInfo).port}/hub/${device.id}/__pty`)
      ws.on("message", (data) => { resolve(String(data)); ws.close() })
      ws.on("error", reject)
    })
    await untilDirect()
    expect(await open()).toBe("direct")
    route.lanPort = 1
    expect(await open()).toBe("tunnel")
    wss.close()
  })

  it("asks for compressed answers unless both the device and the browser are near", async () => {
    const zipped = gzipSync("x".repeat(5_000))
    respond = (req, res) => {
      if (req.headers["accept-encoding"]?.includes("gzip")) res.setHeader("Content-Encoding", "gzip").end(zipped)
      else res.end("plain")
    }
    const headers = { "accept-encoding": "gzip, deflate, br" }
    const tunnelled = await call("/api/list", { headers })
    expect(tunnelled.headers["content-encoding"]).toBe("gzip")
    expect(tunnelled.body.equals(zipped)).toBe(true)
    await untilDirect()
    expect((await call("/api/list", { headers })).body.toString()).toBe("plain")
    const away = await call("/api/list", { headers: { ...headers, host: "hub.example" } })
    expect(away.headers["content-encoding"]).toBe("gzip")
  })
})

describe("the device's port", () => {
  it("is not offered while the server listens to its own machine only", async () => {
    const local = http.createServer()
    const drop = attachDirectAccess(local)
    await listen(local)
    expect(directAccess()).toBeNull()
    drop()
    await new Promise((resolve) => local.close(resolve))
  })

  it("is left alone under Bun, whose connections arrive with a request already read from them", async () => {
    Object.defineProperty(process.versions, "bun", { value: "1.4.3", configurable: true })
    const underBun = http.createServer()
    const listeners = underBun.listeners("connection")
    try {
      attachDirectAccess(underBun)
      expect(underBun.listeners("connection")).toEqual(listeners)
    } finally {
      delete (process.versions as Record<string, string | undefined>).bun
    }
  })

  it("speaks TLS 1.3 only", async () => {
    const negotiate = (maxVersion: "TLSv1.2" | "TLSv1.3") => new Promise((resolve) => {
      const socket = connectTls({ port: route.port, host: "127.0.0.1", ca: directAccess()!.cert, checkServerIdentity: () => undefined, maxVersion }, () => {
        resolve(socket.getProtocol())
        socket.destroy()
      })
      socket.once("error", () => resolve("refused"))
    })
    expect(await negotiate("TLSv1.3")).toBe("TLSv1.3")
    expect(await negotiate("TLSv1.2")).toBe("refused")
  })

  it("lets go of a connection that leaves before TLS is agreed", async () => {
    const socket = connect(route.port, "127.0.0.1")
    await new Promise((resolve) => socket.write(Buffer.from([0x16, 3, 1]), resolve))
    const open = () => new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)))
    await vi.waitFor(async () => expect(await open()).toBe(1))
    socket.destroy()
    await vi.waitFor(async () => expect(await open()).toBe(0))
  })

  it("drops connections that never spoke", async () => {
    const socket = connect(route.port, "127.0.0.1")
    const closed = new Promise((resolve) => socket.once("close", resolve))
    await new Promise((resolve) => socket.once("connect", resolve))
    await vi.waitFor(async () => {
      dropSilent()
      await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error("open")), 50))])
    })
  })
})
