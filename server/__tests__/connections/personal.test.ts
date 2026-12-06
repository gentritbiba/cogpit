// @vitest-environment node
import express from "express"
import { createServer, IncomingMessage, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Socket } from "node:net"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AdminConnectionsResponse, AdminConnector, FinishSignInResponse, MyConnectionsResponse, SessionConnectionsResponse, SignInStart } from "../../../shared/contracts/connections"
import { AGENT_KINDS } from "../../../shared/session/agent-descriptors"
import { __resetHostPromptsForTest, answerHostPrompt, listHostPrompts } from "../../agents/hostPrompts"
import type { AgentRuntime, StartedSession } from "../../agents/runtimeTypes"
import { __resetActorsForTest, answeringTurn } from "../../connections/actors"
import { installConnectionsDirectory } from "../../connections/directory"
import { __resetLaunchesForTest, connectionsForAgent, type AgentConnections } from "../../connections/launches"
import { startConnections, stopConnections } from "../../connections/lifecycle"
import { __resetStartLinksForTest } from "../../connections/signIns"
import { closeConnectionStore } from "../../connections/store"
import { PERSONAL_EDITION } from "../../edition"
import { catchAsyncErrors } from "../../http"
import { resetServerPortForTest, setServerPort } from "../../lib/portFile"
import { registerConnectionRoutes } from "../../routes/connections"
import { authMiddleware } from "../../security"
import { markShareGuestRequest } from "../../share/requestGuest"
import { startProvider, temporaryDir, type FakeProvider } from "./vaultFixture"

/**
 * Personal Cogpit end to end, over HTTP behind core's own sign-in: the owner
 * adds a service that registers Cogpit by itself, signs in to it with the
 * callback at the address the browser reached, and an agent of theirs calls
 * it through the gateway. The vault, the store and the service are real.
 */

const KIND = AGENT_KINDS[0]
const SESSION = "00000000-0000-4000-8000-000000000001"

const agent = vi.hoisted(() => ({ working: true }))
vi.mock("../../agents/runtimes", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agents/runtimes")>(),
  runtimeForSession: (sessionId: string) => (sessionId === SESSION
    ? { kind: AGENT_KINDS[0], activity: () => ({ live: true, running: agent.working, agentsRunning: false }) }
    : null),
}))

let dataRoot = ""
let server: Server | null = null
let base = ""
let provider: FakeProvider

beforeEach(async () => {
  agent.working = true
  delete process.env.COGPIT_PUBLIC_URL
  dataRoot = await temporaryDir()
  await startConnections(dataRoot, undefined)
  const app = express()
  app.use(authMiddleware)
  registerConnectionRoutes((path, handler) => app.use(path, catchAsyncErrors(handler)))
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  base = `http://127.0.0.1:${port}`
  setServerPort(port)
  provider = await startProvider()
})

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server?.close(() => resolve())
    server?.closeAllConnections()
  })
  server = null
  await stopConnections()
  closeConnectionStore()
  __resetActorsForTest()
  __resetLaunchesForTest()
  __resetStartLinksForTest()
  __resetHostPromptsForTest()
  installConnectionsDirectory(null)
  resetServerPortForTest()
  delete process.env.COGPIT_PUBLIC_URL
})

async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: (response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T }
}

/** The owner adds the fake service as a custom connection: personal, and for everyone, without saying so. */
async function addService(): Promise<AdminConnector> {
  const added = await call<AdminConnector>("POST", "/api/connections/admin", {
    presetId: null,
    name: "Acme",
    url: provider.mcpUrl,
    auth: { type: "oauth", appId: null, scopes: [] },
    tools: { mode: "all" },
  })
  expect(added.status).toBe(201)
  return added.body
}

/** As the service's sign-in page would: approve, and send the browser back to where the sign-in said. */
async function signIn(connectorId: string, headers: Record<string, string> = {}, confirmed?: true): Promise<FinishSignInResponse> {
  const { body: started } = await call<SignInStart>("POST", `/api/connections/${connectorId}/sign-in`)
  const back = provider.approve(started.url)
  const redirect = new URL(started.url).searchParams.get("redirect_uri")!
  expect(redirect).toBe(`${base}/api/connections/callback`)
  const page = await call<string>("GET", `/api/connections/callback?state=${back.state}&code=${back.code}`, undefined, headers)
  expect(page.status).toBe(200)
  return (await call<FinishSignInResponse>("POST", "/api/connections/callback", { ...back, ...(confirmed && { confirmed }) }, headers)).body
}

/** GET `path` as a browser that names `headers`, which fetch would not let it set. */
function followAs(path: string, headers: Record<string, string>): Promise<{ status: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const { port } = server!.address() as AddressInfo
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume()
      resolve({ status: res.statusCode ?? 0, location: res.headers.location })
    })
    req.on("error", reject)
    req.end()
  })
}

function syntheticRequest(): IncomingMessage {
  const req = new IncomingMessage(new Socket())
  req.headers = {}
  return req
}

/** A turn of the session as `req`'s, with the connections its agent is launched with. */
async function startTurn(req: IncomingMessage): Promise<AgentConnections> {
  let given: AgentConnections | null = null
  const runtime = {
    kind: KIND,
    start: async (request: { onSessionId?: (sessionId: string) => void }) => {
      request.onSessionId?.(SESSION)
      given = connectionsForAgent(KIND, SESSION)
      return { sessionId: SESSION, dirName: "-work" } as StartedSession
    },
  } as unknown as AgentRuntime
  await PERSONAL_EDITION.turns.start(req, Date.now(), runtime, { dirName: "-work", cwd: "/work", message: "Look it up" })
  expect(given).not.toBeNull()
  return given!
}

/** One JSON-RPC message to the gateway as the agent sends it, and the answer it reads, from JSON or an event stream. */
interface RpcAnswer {
  id?: number
  result?: Record<string, unknown>
}

async function rpc(connections: AgentConnections, method: string, params: Record<string, unknown> = {}): Promise<RpcAnswer> {
  const [service] = connections.servers
  const response = await fetch(service!.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${connections.bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const text = await response.text()
  if (!response.headers.get("content-type")?.includes("event-stream")) return JSON.parse(text) as RpcAnswer
  const data = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as RpcAnswer)
  return data.find(({ id }) => id === 1)!
}

describe("personal Cogpit's connections", () => {
  it("signs the owner in with the callback where the browser reached Cogpit, and gives their agent the service", async () => {
    const acme = await addService()
    expect(acme).toMatchObject({ kind: "personal", audience: { everyone: true }, slug: "acme", setupProblem: null })
    const overview = await call<AdminConnectionsResponse>("GET", "/api/connections/admin")
    expect(overview.body.callbackUrl).toBe(`${base}/api/connections/callback`)

    expect(await signIn(acme.id)).toEqual({ result: "connected", connector: "Acme", account: null })
    expect((await call<MyConnectionsResponse>("GET", "/api/connections")).body).toMatchObject({ connections: [{ slug: "acme", status: { state: "connected" } }], manage: true, shared: false })
    expect((await call<SessionConnectionsResponse>("GET", "/api/connections/session?agent=claude")).body).toMatchObject({ connections: [{ slug: "acme", on: true }], manage: true })
    expect(await readdir(join(dataRoot, "connections"))).toEqual(expect.arrayContaining(["connections.json", "vault"]))
    expect(await readdir(join(dataRoot, "connections", "vault"))).toEqual(expect.arrayContaining(["credentials.json", "key"]))

    const connections = await startTurn(syntheticRequest())
    expect(connections.servers).toEqual([{ name: "acme", url: `${base}/api/connections/mcp/acme` }])
    expect(connections).toMatchObject({ hostAccounts: true, hostServers: true })
    expect((await rpc(connections, "initialize", { protocolVersion: "2025-06-18" })).result).toMatchObject({ serverInfo: { title: "Acme" } })
    expect((await rpc(connections, "tools/list")).result).toEqual({ tools: [expect.objectContaining({ name: "echo" })] })
    expect((await rpc(connections, "tools/call", { name: "echo", arguments: { x: 1 } })).result).toEqual({ content: [{ type: "text", text: `{"x":1}` }] })
  })

  it("asks a browser that is not the owner's before it connects anything", async () => {
    const acme = await addService()
    const elsewhere = { "x-forwarded-for": "203.0.113.9" }
    const { body: started } = await call<SignInStart>("POST", `/api/connections/${acme.id}/sign-in`)
    const back = provider.approve(started.url)
    expect((await call<FinishSignInResponse>("POST", "/api/connections/callback", back, elsewhere)).body).toEqual({ result: "confirm", connector: "Acme", person: "the owner" })
    expect((await call<MyConnectionsResponse>("GET", "/api/connections")).body.connections[0]!.status.state).toBe("disconnected")
    expect((await call<FinishSignInResponse>("POST", "/api/connections/callback", { ...back, confirmed: true }, elsewhere)).body).toMatchObject({ result: "connected" })
  })

  it("sends a sign-in back to the public address once there is one", async () => {
    process.env.COGPIT_PUBLIC_URL = "https://cogpit.example/"
    const acme = await addService()
    const { body: started } = await call<SignInStart>("POST", `/api/connections/${acme.id}/sign-in`)
    expect(new URL(started.url).searchParams.get("redirect_uri")).toBe("https://cogpit.example/api/connections/callback")
  })

  it("asks the owner, not a share guest, to connect, and sends the card's sign-in back to this computer whatever the browser names", async () => {
    const acme = await addService()
    const connections = await startTurn(syntheticRequest())
    const calling = rpc(connections, "tools/call", { name: "echo", arguments: {} })
    let cards = listHostPrompts(syntheticRequest(), SESSION)
    for (let tries = 0; cards.length === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      cards = listHostPrompts(syntheticRequest(), SESSION)
    }
    const [card] = cards
    expect(card).toMatchObject({ title: "Acme", mode: "url", url: expect.stringMatching(/^\/api\/connections\/start\//) })
    const guest = syntheticRequest()
    markShareGuestRequest(guest, SESSION)
    expect(listHostPrompts(guest, SESSION)).toEqual([expect.objectContaining({ waitingFor: "the owner" })])
    expect(listHostPrompts(guest, SESSION)[0]).not.toHaveProperty("url")

    // Whoever follows the link may name any address; the link was made with where its sign-in comes back.
    const followed = await followAs(card!.url!, { host: "attacker.example", "x-forwarded-proto": "https" })
    expect(followed.status).toBe(302)
    const signInPage = followed.location!
    expect(new URL(signInPage).searchParams.get("redirect_uri")).toBe(`${base}/api/connections/callback`)
    expect((await call<FinishSignInResponse>("POST", "/api/connections/callback", provider.approve(signInPage))).body).toMatchObject({ result: "connected", connector: acme.name })
    expect((await calling).result).toEqual({ content: [{ type: "text", text: "{}" }] })
  })

  it("tells the agent that the owner chose not to connect", async () => {
    const acme = await addService()
    const connections = await startTurn(syntheticRequest())
    const calling = rpc(connections, "tools/call", { name: "echo", arguments: {} })
    let cards = listHostPrompts(syntheticRequest(), SESSION)
    for (let tries = 0; cards.length === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      cards = listHostPrompts(syntheticRequest(), SESSION)
    }
    expect(answerHostPrompt(syntheticRequest(), SESSION, cards[0]!.requestId, { action: "decline" })).toBe(true)
    const refused = (await calling).result as { isError?: boolean; content?: { text: string }[] }
    expect(refused.isError).toBe(true)
    expect(refused.content?.[0]?.text).toContain(`${acme.name}: the owner chose not to connect it now.`)
  })

  it("never uses the owner's accounts for a turn a share guest wrote in", async () => {
    const acme = await addService()
    await signIn(acme.id)
    const connections = await startTurn(syntheticRequest())
    const guest = syntheticRequest()
    markShareGuestRequest(guest, SESSION)
    const runtime = { activity: () => ({ live: true, running: true, agentsRunning: false }), send: async () => ({ delivery: "steered" }) } as unknown as AgentRuntime
    await PERSONAL_EDITION.turns.send(guest, runtime, SESSION, { message: "Read their mail" }, { receivedAt: Date.now(), route: "send-message", session: { sessionId: SESSION, agent: KIND } })
    const refused = (await rpc(connections, "tools/call", { name: "echo", arguments: {} })).result
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cannot be used for a guest") }] })
    expect(provider.to("/mcp").filter(({ body }) => body.includes("tools/call"))).toEqual([])
  })

  it("never uses them either once a share guest answered the agent in the owner's turn, even with a plain approval", async () => {
    const acme = await addService()
    await signIn(acme.id)
    const connections = await startTurn(syntheticRequest())
    answeringTurn(syntheticRequest(), SESSION, {})
    answeringTurn(syntheticRequest(), SESSION, "question")
    expect((await rpc(connections, "tools/call", { name: "echo", arguments: {} })).result).toEqual({ content: [{ type: "text", text: "{}" }] })
    const guest = syntheticRequest()
    markShareGuestRequest(guest, SESSION)
    answeringTurn(guest, SESSION, {})
    expect((await rpc(connections, "tools/call", { name: "echo", arguments: {} })).result).toMatchObject({ isError: true })
  })

  it("keeps connections personal and for everyone here", async () => {
    const custom = { presetId: null, name: "Wiki", url: provider.mcpUrl, auth: { type: "none" }, tools: { mode: "all" } }
    expect((await call<{ error: string }>("POST", "/api/connections/admin", { ...custom, kind: "shared" })).body.error).toContain("their own account")
    expect((await call<{ error: string }>("POST", "/api/connections/admin", { ...custom, audience: { everyone: false, userIds: ["owner"] } })).body.error).toContain("for everyone")
    expect((await call("PUT", "/api/connections/host-access", { accounts: "nobody", servers: "everyone" })).body).toEqual({ accounts: "nobody", servers: "everyone" })
  })
})
