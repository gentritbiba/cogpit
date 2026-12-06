import { vi } from "vitest"
import { __resetEditionUiForTest } from "@/edition/registry"
import { __resetCapabilitiesForTest } from "@/lib/capabilities"
import { __resetIdentityForTest } from "@/lib/device"
import type {
  AdminConnectionsResponse,
  AdminConnector,
  ConnectionStatus,
  ConnectorPreset,
  MyConnection,
  SessionConnection,
} from "../../../../shared/contracts/connections"
import { __resetConnectionsApiForTest } from "../connectionsApi"
import { __resetSignInsForTest } from "../signIn"
import { __resetStartHashForTest } from "../startHash"

export function status(state: ConnectionStatus["state"], overrides: Partial<ConnectionStatus> = {}): ConnectionStatus {
  return { state, account: null, connectedAt: state === "connected" ? 1 : null, problem: null, ...overrides }
}

export function connection(id: string, name: string, overrides: Partial<MyConnection> = {}): MyConnection {
  return {
    id,
    slug: id,
    name,
    description: `About ${name}`,
    presetId: id,
    kind: "personal",
    auth: "oauth",
    services: [{ slug: id, label: name }],
    keyHelp: null,
    ready: true,
    status: status("disconnected"),
    ...overrides,
  }
}

export function connector(id: string, name: string, overrides: Partial<AdminConnector> = {}): AdminConnector {
  return {
    id,
    slug: id,
    name,
    description: `About ${name}`,
    presetId: id,
    kind: "personal",
    audience: { everyone: true },
    tools: { mode: "all" },
    services: [{ slug: id, label: name, url: `https://${id}.example.com/mcp` }],
    auth: { type: "oauth", appId: null, scopes: [] },
    enabled: true,
    createdAt: 1,
    createdBy: "u_alice",
    shared: null,
    people: [],
    setupProblem: null,
    ...overrides,
  }
}

export function preset(id: string, name: string, overrides: Partial<ConnectorPreset> = {}): ConnectorPreset {
  return {
    id,
    name,
    group: "Work",
    description: `About ${name}`,
    kind: "personal",
    tools: { mode: "all" },
    auth: { type: "oauth", provider: null, scopes: [] },
    services: [{ slug: id, label: name, url: `https://${id}.example.com/mcp`, scopes: [], default: true }],
    ...overrides,
  }
}

const service = (slug: string, label: string, included: boolean) =>
  ({ slug, label, url: `https://${slug}.example.com/mcp`, scopes: [], default: included })

export const PRESETS: ConnectorPreset[] = [
  preset("google", "Google Workspace", {
    group: "Google",
    auth: { type: "oauth", provider: "google", scopes: [] },
    services: [service("gmail", "Gmail", true), service("drive", "Drive", true), service("slides", "Slides", false)],
  }),
  preset("google-analytics", "Google Analytics", {
    group: "Google",
    kind: "shared",
    tools: { mode: "read" },
    auth: { type: "oauth", provider: "google", scopes: [] },
  }),
  preset("slack", "Slack", { auth: { type: "oauth", provider: "slack", scopes: ["search:read.public", "chat:write"] } }),
  preset("clickup", "ClickUp"),
  preset("keywordtool", "Keyword Tool", {
    group: "Marketing",
    kind: "shared",
    auth: { type: "key", header: "Authorization", prefix: "Bearer ", help: "Under API access.", helpUrl: "https://keywordtool.example.com" },
  }),
]

export const CALLBACK_URL = "https://cogpit.example.com/api/connections/callback"

type Handler = (body: unknown) => Response | Promise<Response>

export function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json" } })
}

export interface ConnectionsServer {
  mine: MyConnection[]
  /** Whether the server tells the caller they manage connections. */
  manage: boolean
  /** Whether its connections can be shared logins for chosen people, as a team server's can. */
  shared: boolean
  admin: AdminConnectionsResponse
  session: { connections: SessionConnection[]; canSwitch: boolean }
  /** Answers `method path` with `handler` instead of the state above. */
  on(method: string, path: string, handler: Handler): void
  /** The bodies `method path` was sent. */
  sent(method: string, path: string): unknown[]
  /** The addresses a GET of `path` was sent to, queries included. */
  reads(path: string): string[]
}

/** A personal server's connections API behind `fetch`: its owner manages them, and none are shared, unless set otherwise. */
export function connectionsServer(): ConnectionsServer {
  const handlers = new Map<string, Handler>()
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
  const server: ConnectionsServer = {
    mine: [],
    manage: true,
    shared: false,
    admin: {
      connectors: [],
      apps: [],
      presets: PRESETS,
      hostAccess: { accounts: "everyone", servers: "everyone" },
      callbackUrl: CALLBACK_URL,
    },
    session: { connections: [], canSwitch: true },
    on: (method, path, handler) => void handlers.set(`${method} ${path}`, handler),
    sent: (method, path) => calls().filter((call) => call.method === method && call.path === path).map((call) => call.body),
    reads: (path) => calls().filter((call) => call.method === "GET" && call.path === path).map((call) => call.url),
  }

  function parse(input: RequestInfo | URL, init?: RequestInit) {
    const url = String(input)
    return {
      url,
      path: url.split("?")[0],
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined,
    }
  }
  const calls = () => fetchMock.mock.calls.map(([input, init]) => parse(input, init))

  fetchMock.mockImplementation(async (input, init) => {
    const { method, path, body } = parse(input, init)
    const handler = handlers.get(`${method} ${path}`)
    if (handler) return handler(body)
    // A machine reached through the hub answers as this one does, unless a test says otherwise.
    switch (`${method} ${path.replace(/^\/hub\/[^/]+(?=\/api\/)/, "")}`) {
      case "GET /api/hello": return json({ app: "cogpit", connectionsApi: 1 })
      case "GET /api/connections": return json({ connections: server.mine, manage: server.manage, shared: server.shared })
      case "GET /api/connections/admin": return json(server.admin)
      case "GET /api/connections/session": return json({ ...server.session, manage: server.manage })
      default: return json({ error: `Unexpected ${method} ${path}` }, 500)
    }
  })
  vi.stubGlobal("fetch", fetchMock)
  return server
}

export function resetConnections(): void {
  __resetSignInsForTest()
  __resetStartHashForTest()
  __resetCapabilitiesForTest()
  __resetEditionUiForTest()
  __resetIdentityForTest()
  __resetConnectionsApiForTest()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  window.history.replaceState(null, "", "/")
}
