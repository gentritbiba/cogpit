import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach } from "vitest"
import { createLocalVault, type LocalVaultOptions } from "../../connections/vault/local"
import type { Connect } from "../../connections/vault/smallRequest"
import type { Vault, VaultConnector } from "../../connections/vault/types"

/** Real servers on this computer that behave like an authorization server and an MCP service. */

export interface Received {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: string
}

export interface FakeServer {
  url: string
  received: Received[]
  /** The requests to one path. */
  to(path: string): Received[]
  close(): Promise<void>
}

const open: (() => Promise<void>)[] = []

// Last opened, first closed: a vault still says goodbye to its servers and writes to its directory.
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close()
})

/** Every name leads to the same public address; what is reached there is up to the test's fetch. */
export const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }]

export const yes = () => true

/** Short requests by way of a test's fetch. */
function connectThrough(fetchWith: typeof fetch): Connect {
  return async (url, _address, outgoing) => {
    const response = await fetchWith(url, { ...outgoing, redirect: "manual" })
    return { status: response.status, headers: response.headers, body: response.body ?? (async function* () {})() }
  }
}

/** A vault in a directory of its own, or in `dir`, closed after the test. All its requests go through `fetch` when there is one. */
export async function openTestVault({ dir, ...options }: Partial<LocalVaultOptions> = {}): Promise<Vault> {
  const vault = createLocalVault({
    dir: dir ?? await temporaryDir(),
    lookup: publicLookup,
    ...(options.fetch && { connect: connectThrough(options.fetch) }),
    ...options,
  })
  await vault.open()
  open.push(() => vault.close())
  return vault
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = []
  for await (const part of req as AsyncIterable<Buffer>) parts.push(part)
  return Buffer.concat(parts).toString("utf-8")
}

export async function startServer(handle: (received: Received, res: ServerResponse) => unknown): Promise<FakeServer> {
  const received: Received[] = []
  const server = createServer((req, res) => {
    void readBody(req).then(async (body) => {
      const entry: Received = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body }
      received.push(entry)
      await handle(entry, res)
    }).catch((error: unknown) => {
      console.error(error)
      res.destroy()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const close = () => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  open.push(close)
  return { url: `http://127.0.0.1:${port}`, received, to: (path) => received.filter((entry) => entry.path.split("?")[0] === path), close }
}

export async function temporaryDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cogpit-vault-"))
  open.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export function sendJson(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers })
  res.end(JSON.stringify(body))
}

/** The parts of a client's message these servers read. */
export interface RpcMessage {
  id?: number
  method?: string
  params: {
    protocolVersion?: string
    name?: string
    arguments?: Record<string, unknown>
    cursor?: string
    requestState?: unknown
    inputResponses?: unknown
    _meta?: { progressToken?: unknown }
  }
  result?: { action?: string }
  error?: unknown
}

export type McpHandler = (message: RpcMessage, received: Received, res: ServerResponse) => unknown

export const ECHO_TOOL = { name: "echo", description: "Says it back", inputSchema: { type: "object", properties: {} }, _meta: { hidden: true } }

/** The usual answers to everything but tool calls. */
export function answerMcp(message: RpcMessage, res: ServerResponse, { session, tools = [ECHO_TOOL] }: { session?: string; tools?: unknown[] } = {}): void {
  if (message.method === "initialize") {
    return sendJson(res, {
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } },
    }, 200, session ? { "mcp-session-id": session } : {})
  }
  if (message.id === undefined || message.method === undefined) {
    res.writeHead(202).end()
    return
  }
  if (message.method === "tools/list") return sendJson(res, { jsonrpc: "2.0", id: message.id, result: { tools } })
  sendJson(res, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify(message.params.arguments ?? {}) }] } })
}

export function sendEvents(res: ServerResponse): (message: unknown) => void {
  res.writeHead(200, { "content-type": "text/event-stream" })
  return (message) => void res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)
}

export interface FakeProviderOptions {
  /** Metadata fields over the usual ones; undefined removes one. */
  metadata?: Record<string, unknown>
  resource?: Record<string, unknown> | null
  registration?: Record<string, unknown>
  token?: (form: URLSearchParams, received: Received) => { status?: number; body: unknown } | null
  mcp?: McpHandler
}

export interface FakeProvider extends FakeServer {
  mcpUrl: string
  connector: VaultConnector
  validTokens: Set<string>
  validRefreshTokens: Set<string>
  /** As a person agreeing on the sign-in page: what the browser comes back with. */
  approve(authorizationUrl: string): { state: string; code: string; iss: string }
  tokenForms(): URLSearchParams[]
}

/** An authorization server and the MCP service it protects, on one origin. */
export async function startProvider(options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const validTokens = new Set<string>()
  const validRefreshTokens = new Set<string>()
  const codes = new Map<string, URLSearchParams>()

  function issue(res: ServerResponse): void {
    const accessToken = `access-${randomUUID()}`
    const refreshToken = `refresh-${randomUUID()}`
    validTokens.add(accessToken)
    validRefreshTokens.add(refreshToken)
    sendJson(res, { access_token: accessToken, token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken, scope: "read write" })
  }

  function token(received: Received, res: ServerResponse): void {
    const form = new URLSearchParams(received.body)
    const custom = options.token?.(form, received)
    if (custom) return sendJson(res, custom.body, custom.status ?? 200)
    if (form.get("grant_type") === "refresh_token") {
      if (!validRefreshTokens.delete(form.get("refresh_token") ?? "")) return sendJson(res, { error: "invalid_grant" }, 400)
      return issue(res)
    }
    const asked = codes.get(form.get("code") ?? "")
    codes.delete(form.get("code") ?? "")
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")
    if (!asked || asked.get("code_challenge") !== challenge || asked.get("redirect_uri") !== form.get("redirect_uri")) {
      return sendJson(res, { error: "invalid_grant" }, 400)
    }
    issue(res)
  }

  const server = await startServer((received, res) => {
    const base = `http://${received.headers.host}`
    switch (received.path.split("?")[0]) {
      case "/.well-known/oauth-protected-resource/mcp":
        if (options.resource === null) return sendJson(res, {}, 404)
        return sendJson(res, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["read", "write"], ...options.resource })
      case "/.well-known/oauth-authorization-server":
        return sendJson(res, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          revocation_endpoint: `${base}/revoke`,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          authorization_response_iss_parameter_supported: true,
          ...options.metadata,
        })
      case "/register":
        return sendJson(res, { client_id: `client-${randomUUID()}`, token_endpoint_auth_method: "none", ...options.registration }, 201)
      case "/token":
        return token(received, res)
      case "/revoke":
        return sendJson(res, {})
      case "/mcp": {
        const header = received.headers.authorization?.replace("Bearer ", "") ?? ""
        if (!validTokens.has(header)) {
          return sendJson(res, { error: "invalid_token" }, 401, {
            "www-authenticate": `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"`,
          })
        }
        if (received.method !== "POST") return res.writeHead(200).end()
        const message = JSON.parse(received.body) as RpcMessage
        return options.mcp ? options.mcp(message, received, res) : answerMcp(message, res)
      }
      default:
        return sendJson(res, {}, 404)
    }
  })

  return {
    ...server,
    mcpUrl: `${server.url}/mcp`,
    validTokens,
    validRefreshTokens,
    connector: testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }] }),
    approve(authorizationUrl) {
      const { searchParams } = new URL(authorizationUrl)
      const code = `code-${randomUUID()}`
      codes.set(code, searchParams)
      return { state: searchParams.get("state") ?? "", code, iss: server.url }
    },
    tokenForms: () => server.to("/token").map(({ body }) => new URLSearchParams(body)),
  }
}

export function testConnector(fields: Partial<VaultConnector> = {}): VaultConnector {
  return {
    id: "c1",
    name: "Acme",
    services: [{ slug: "main", label: "Main", url: "http://127.0.0.1:1/mcp" }],
    auth: { type: "oauth", appId: null, scopes: [] },
    provider: null,
    sameTools: true,
    identify: null,
    ...fields,
  }
}

/** A fetch that reaches `server` for every public address, under the host's name: `/gmailmcp.googleapis.com/mcp/v1`. */
export function fetchThrough(server: FakeServer): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input))
    return fetch(`${server.url}/${url.host}${url.pathname}${url.search}`, init)
  }
}

export function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part(claims)}.signature`
}

export async function eventually(check: () => boolean): Promise<void> {
  const until = Date.now() + 4_000
  while (!check()) {
    if (Date.now() > until) throw new Error("It never happened")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
