// @vitest-environment node
import express from "express"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_KINDS, descriptorFor } from "../../../shared/session/agent-descriptors"
import { installConnectionsDirectory } from "../../connections/directory"
import { connectionsForAgent } from "../../connections/launches"
import { startConnections, stopConnections } from "../../connections/lifecycle"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { addConnector, closeConnectionStore, listConnectors, saveHostAccess, switchConnector } from "../../connections/store"
import { catchAsyncErrors } from "../../http"
import { StoreLoadError } from "../../lib/ownerOnlyStore"
import { resetServerPortForTest, setServerPort } from "../../lib/portFile"
import { registerConnectionRoutes } from "../../routes/connections"
import { temporaryDir } from "./vaultFixture"

/** Opening connections at boot, and what an unreadable store does to it. */

const disk = vi.hoisted(() => ({ failing: false }))
vi.mock("../../atomicJsonFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../atomicJsonFile")>()
  return {
    ...actual,
    writeOwnerOnlyText: async (...args: Parameters<typeof actual.writeOwnerOnlyText>) => {
      if (disk.failing) throw new Error("disk full")
      return actual.writeOwnerOnlyText(...args)
    },
  }
})

const SESSION = "00000000-0000-4000-8000-000000000001"
const KINDS = AGENT_KINDS.filter((kind) => descriptorFor(kind).capabilities.connections)

let dataRoot = ""
let said: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  dataRoot = await temporaryDir()
  setServerPort(1)
  said = vi.spyOn(console, "error").mockImplementation(() => undefined)
})

afterEach(async () => {
  await stopConnections()
  closeConnectionStore()
  installConnectionsDirectory(null)
  resetServerPortForTest()
  said.mockRestore()
})

/** Every file under the store's directory with its bytes, to tell whether anything was written. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
  return Object.fromEntries(await Promise.all(files.map(async (path) => [path.slice(dir.length), (await readFile(path)).toString("base64")] as const)))
}

const CLOSED_HOST = { servers: [], hostAccounts: false, hostServers: false }

/** A store that once held a connection, closed again, as a restart finds it; `hostClosed` keeps the host's own accounts and servers from agents. */
async function storeWithConnection({ hostClosed = false } = {}): Promise<string> {
  await startConnections(dataRoot, undefined)
  if (hostClosed) await saveHostAccess({ accounts: "nobody", servers: "nobody" })
  await addConnector({
    name: "Acme",
    description: "",
    presetId: null,
    kind: "personal",
    audience: { everyone: true },
    tools: { mode: "all" },
    services: [{ slug: "main", label: "Acme", url: "https://acme.example/mcp" }],
    auth: { type: "none" },
    enabled: true,
    createdBy: "owner",
  })
  expect(connectionsForAgent(KINDS[0]!, SESSION)?.servers).toEqual([{ name: "acme", url: "http://127.0.0.1:1/api/connections/mcp/acme" }])
  const owner = await readFile(join(dataRoot, "connections", "connections-owner.json"), "utf8")
  await stopConnections()
  lastOwner = JSON.parse(owner) as Record<string, unknown>
  closeConnectionStore()
  return join(dataRoot, "connections")
}

/** The owner record the last store held, as a crashed or running server leaves it. */
let lastOwner: Record<string, unknown> = {}

async function routesAnswer(path: string): Promise<{ status: number; body: unknown }> {
  const app = express()
  registerConnectionRoutes((mount, handler) => app.use(mount, catchAsyncErrors(handler)))
  const server: Server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)
    return { status: response.status, body: await response.json() }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe("personal Cogpit's connections at boot", () => {
  it("start without them when the vault cannot be read: no agent gets the gateway, the routes say so, and nothing is written", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "vault", "credentials.json"), "{ not what the vault wrote")
    const before = await snapshot(dir)

    await expect(startConnections(dataRoot, undefined)).resolves.toEqual(expect.any(Function))
    expect(said).toHaveBeenCalledWith(expect.stringContaining("Connections could not open"), expect.any(StoreLoadError))
    for (const kind of KINDS) expect([kind, connectionsForAgent(kind, SESSION)]).toEqual([kind, null])
    for (const path of ["/api/connections", "/api/connections/admin", "/api/connections/callback"]) {
      expect(await routesAnswer(path)).toEqual({
        status: 503,
        body: { error: "Connections could not open. Your sign-ins are kept; see the log.", code: "CONNECTIONS_UNAVAILABLE" },
      })
    }
    await stopConnections()
    expect(await snapshot(dir)).toEqual(before)
  })

  it("start without them when their own list cannot be read, and leave the vault unmade", async () => {
    const dir = join(dataRoot, "connections")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "connections.json"), "{ half a file")
    const before = await snapshot(dir)

    await startConnections(dataRoot, undefined)
    expect(said).toHaveBeenCalledWith(expect.stringContaining("Connections could not open"), expect.any(StoreLoadError))
    expect((await routesAnswer("/api/connections")).status).toBe(503)
    await stopConnections()
    expect(await snapshot(dir)).toEqual(before)
    expect(await readdir(dir)).toEqual(["connections.json"])
  })
})

describe("the host's own accounts and MCP servers while the gateway is closed", () => {
  it("stay as closed as the store said when only the vault cannot be read", async () => {
    const dir = await storeWithConnection({ hostClosed: true })
    await writeFile(join(dir, "vault", "credentials.json"), "{ not what the vault wrote")
    await startConnections(dataRoot, undefined)
    for (const kind of KINDS) expect([kind, connectionsForAgent(kind, SESSION)]).toEqual([kind, expect.objectContaining(CLOSED_HOST)])
  })

  it("stay closed while the store that says so cannot be read", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections.json"), "{ half a file")
    await startConnections(dataRoot, undefined)
    for (const kind of KINDS) expect([kind, connectionsForAgent(kind, SESSION)]).toEqual([kind, expect.objectContaining(CLOSED_HOST)])
  })
})

describe("two servers on one data folder", () => {
  const IN_USE = "Connections are open in another Cogpit that uses the same data folder. Quit that one, then restart this Cogpit."

  it("leave connections to the one that opened them: the other answers why, keeps the host closed to agents, and writes nothing", async () => {
    // The store allows the host's own accounts and servers, which the other server may change at any time.
    const dir = await storeWithConnection()
    // Still running: this test's parent process stands in for the other server.
    await writeFile(join(dir, "connections-owner.json"), JSON.stringify({ ...lastOwner, pid: process.ppid }))
    const before = await snapshot(dir)

    await expect(startConnections(dataRoot, undefined)).resolves.toEqual(expect.any(Function))
    expect(await routesAnswer("/api/connections")).toEqual({ status: 503, body: { error: IN_USE, code: "CONNECTIONS_UNAVAILABLE" } })
    expect(connectionsForAgent(KINDS[0]!, SESSION)).toMatchObject(CLOSED_HOST)
    await stopConnections()
    expect(await snapshot(dir)).toEqual(before)
  })

  it("leave them so in an edition that requires them too, which still boots", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections-owner.json"), JSON.stringify({ ...lastOwner, pid: process.ppid }))
    const required = { ...PERSONAL_CONNECTIONS, storage: { ...PERSONAL_CONNECTIONS.storage, required: true } }
    await expect(startConnections(dataRoot, required)).resolves.toEqual(expect.any(Function))
    expect((await routesAnswer("/api/connections")).status).toBe(503)
  })

  it("are no excuse for a lock record that cannot be read: an edition that requires them stops boot with what is wrong", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections-owner.json"), "{ not an owner")
    const required = { ...PERSONAL_CONNECTIONS, storage: { ...PERSONAL_CONNECTIONS.storage, required: true } }
    await expect(startConnections(dataRoot, required)).rejects.toThrow("Connections lock has missing or malformed ownership")
  })

  it("are no excuse for it in personal Cogpit either, which says connections could not open", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections-owner.json"), "{ not an owner")
    await expect(startConnections(dataRoot, undefined)).resolves.toEqual(expect.any(Function))
    expect(await routesAnswer("/api/connections")).toEqual({
      status: 503,
      body: { error: "Connections could not open. Your sign-ins are kept; see the log.", code: "CONNECTIONS_UNAVAILABLE" },
    })
    expect(connectionsForAgent(KINDS[0]!, SESSION)).toMatchObject(CLOSED_HOST)
  })

  it("take over what a server that is gone left behind", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections-owner.json"), JSON.stringify({ ...lastOwner, pid: spawnSync(process.execPath, ["-e", ""]).pid }))
    await startConnections(dataRoot, undefined)
    expect(await routesAnswer("/api/connections")).toMatchObject({ status: 200 })
  })
})

describe("a Vite config reload", () => {
  it("hands connections to the replacement server, though it runs a fresh copy of the server's modules", async () => {
    const first = { lifecycle: await import("../../connections/lifecycle"), service: await import("../../connections/service") }
    const stopFirst = await first.lifecycle.startConnections(dataRoot, undefined)
    expect(first.service.connectionsOpen()).toBe(true)

    vi.resetModules()
    const second = { lifecycle: await import("../../connections/lifecycle"), service: await import("../../connections/service") }
    expect(second.lifecycle).not.toBe(first.lifecycle)
    // Vite starts the replacement before it closes the old server.
    const stopSecond = await second.lifecycle.startConnections(dataRoot, undefined)
    expect([first.service.connectionsOpen(), second.service.connectionsOpen()]).toEqual([false, true])
    expect(second.lifecycle.connectionsClosedMessage()).not.toContain("another Cogpit")

    await stopFirst()
    expect(second.service.connectionsOpen()).toBe(true)
    await stopSecond()
    expect(second.service.connectionsOpen()).toBe(false)
  })
})

describe("letting the folder go", () => {
  it("is done once by a server that starts anew in the same process, and an older stop arriving late changes nothing", async () => {
    // As a Vite restart does: the new server starts before the old one's close handler runs.
    const stopFirst = await startConnections(dataRoot, undefined)
    await startConnections(dataRoot, undefined)
    expect((await routesAnswer("/api/connections")).status).toBe(200)
    // Opened again, not taken for another server's: the host stays as the store allows.
    expect(connectionsForAgent(KINDS[0]!, SESSION)).toBeNull()
    await stopFirst()
    expect((await routesAnswer("/api/connections")).status).toBe(200)
  })

  it("leaves no write behind for whoever holds it next, a failed one's retry included", async () => {
    const dir = await storeWithConnection()
    await startConnections(dataRoot, undefined)
    disk.failing = true
    switchConnector(SESSION, listConnectors()[0]!.id, false)
    await stopConnections()
    disk.failing = false
    // The writer retries a failed write after a second.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(existsSync(join(dir, "connection-sessions.json"))).toBe(false)
  })
})

describe("an edition's connections that it requires", () => {
  it("stop boot when they cannot be read, telling the operator where to recover them", async () => {
    const dir = await storeWithConnection()
    await writeFile(join(dir, "connections.json"), "{ half a file")
    const required = { ...PERSONAL_CONNECTIONS, storage: { ...PERSONAL_CONNECTIONS.storage, required: true, help: "see the operator guide" } }

    const failure = await startConnections(dataRoot, required).then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(StoreLoadError)
    const { message } = failure as Error
    expect(message.startsWith(`Cannot load ${join(dir, "connections.json")}: `)).toBe(true)
    expect(message.endsWith(". Restore it from a backup or remove the offending entry; see the operator guide.")).toBe(true)
    expect(said).not.toHaveBeenCalled()
  })
})
