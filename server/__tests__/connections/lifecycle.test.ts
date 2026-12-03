// @vitest-environment node
import express from "express"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_KINDS, descriptorFor } from "../../../shared/session/agent-descriptors"
import { installConnectionsDirectory } from "../../connections/directory"
import { connectionsForAgent } from "../../connections/launches"
import { startConnections, stopConnections } from "../../connections/lifecycle"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { addConnector, closeConnectionStore } from "../../connections/store"
import { catchAsyncErrors } from "../../http"
import { StoreLoadError } from "../../lib/ownerOnlyStore"
import { resetServerPortForTest, setServerPort } from "../../lib/portFile"
import { registerConnectionRoutes } from "../../routes/connections"
import { temporaryDir } from "./vaultFixture"

/** Opening connections at boot, and what an unreadable store does to it. */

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

/** A store that once held a connection, closed again, as a restart finds it. */
async function storeWithConnection(): Promise<string> {
  await startConnections(dataRoot, undefined)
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
  await stopConnections()
  closeConnectionStore()
  return join(dataRoot, "connections")
}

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

    await expect(startConnections(dataRoot, undefined)).resolves.toBeUndefined()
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
