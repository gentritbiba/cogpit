import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomBytes } from "node:crypto"
import { canonicalSessionId, type AgentKind } from "../../shared/session/agent-descriptors"
import { serverPort } from "../lib/portFile"
import type { Connector, ConnectorService } from "../../shared/contracts/connections"
import { forgetTurn, launchCaller } from "./actors"
import { seenBeside } from "./audience"
import { connectionsDirectory, type ConnectionPerson } from "./directory"
import { connectionsOpen, knownTools, usableLogin } from "./service"
import { consentOf, currentHostAccess, forgetSessionChoices, isOff, listConnectors, mayUse, serverName } from "./store"

/**
 * What each agent is launched with: one MCP server per service, all reached
 * through the gateway with a bearer that names the session and nothing else.
 * The bearer outlives the agent's turns, so who is asking is read per call.
 * Agents whose descriptor has the `connections` capability take them as they
 * start or resume (`server/agents/`).
 */

export const GATEWAY_PATH = "/api/connections/mcp"

/** An MCP server of Cogpit's own that an agent reaches over HTTP on this host. */
export interface AgentConnectionServer {
  /** `[a-z0-9-]+`, unique among the servers. */
  name: string
  url: string
}

/** What an agent gets as it starts or resumes, beside what the host set up for it. */
export interface AgentConnections {
  servers: readonly AgentConnectionServer[]
  /** What the servers authenticate the agent by, as a bearer. A secret: it never goes on a command line. */
  bearer: string
  /** Whether it keeps the accounts connected inside its own subscription. */
  hostAccounts: boolean
  /** Whether it keeps the MCP servers set up on the host or in the project. */
  hostServers: boolean
  /** Equal as long as an agent given these has nothing to be given anew. */
  revision: string
  /** Names the session of an agent that started before it had an id. Call it before the agent's first turn. */
  bind(sessionId: string): void
}

const PENDING = Symbol("a session without an id yet")
/** Starts that never got an id leave theirs behind. */
const MAX_PENDING = 500
const sessionOfToken = new Map<string, string | typeof PENDING>()
const tokenOfSession = new Map<string, string>()

function newToken(): string {
  return `cgc_${randomBytes(32).toString("base64url")}`
}

function keyOf(sessionId: string): string {
  return canonicalSessionId(sessionId) ?? sessionId
}

function tokenFor(sessionId: string): string {
  const key = keyOf(sessionId)
  const held = tokenOfSession.get(key)
  if (held) return held
  const token = newToken()
  tokenOfSession.set(key, token)
  sessionOfToken.set(token, key)
  return token
}

function pendingToken(): string {
  const pending = [...sessionOfToken].filter(([, session]) => session === PENDING)
  if (pending.length >= MAX_PENDING) sessionOfToken.delete(pending[0]![0])
  const token = newToken()
  sessionOfToken.set(token, PENDING)
  return token
}

/** The session a gateway bearer belongs to; null for one that is unknown or has no session yet. */
export function sessionOf(token: string): string | null {
  const session = sessionOfToken.get(token)
  return typeof session === "string" ? session : null
}

/** How long an agent that asks before its session has an id waits for one. */
const BIND_WAIT_MS = 10_000

/** `sessionOf`, for an agent that starts its servers while the server still learns its session's id. */
export async function sessionSoon(token: string): Promise<string | null> {
  const until = Date.now() + BIND_WAIT_MS
  while (sessionOfToken.get(token) === PENDING && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25))
  return sessionOf(token)
}

function forgetLaunches(sessionId: string): void {
  const token = tokenOfSession.get(keyOf(sessionId))
  if (token === undefined) return
  tokenOfSession.delete(keyOf(sessionId))
  sessionOfToken.delete(token)
}

/** A deleted session keeps no switches, turn or bearer. */
export function forgetSessionConnections(sessionId: string): void {
  forgetSessionChoices(sessionId)
  forgetTurn(sessionId)
  forgetLaunches(sessionId)
}

export function __resetLaunchesForTest(): void {
  sessionOfToken.clear()
  tokenOfSession.clear()
}

export function serviceByName(name: string): { connector: Connector; service: ConnectorService } | null {
  for (const connector of listConnectors()) {
    const service = connector.services.find((candidate) => serverName(connector, candidate) === name)
    if (service) return { connector, service }
  }
  return null
}

function servers(people: readonly ConnectionPerson[], port: number): AgentConnectionServer[] {
  return listConnectors()
    .filter((connector) => connector.enabled && (connector.audience.everyone || people.some(({ userId }) => mayUse(connector, userId))))
    .flatMap((connector) => connector.services.map((service) => ({
      name: serverName(connector, service),
      url: `http://127.0.0.1:${port}${GATEWAY_PATH}/${serverName(connector, service)}`,
    })))
}

/**
 * Everything that would change what a running agent lists, so it is given its
 * connections anew: the tools themselves as `person` would be listed them, what
 * an admin allows of them, and what is off in the session.
 */
function revisionOf(sessionId: string | null, given: readonly AgentConnectionServer[], person: ConnectionPerson | null, host: { hostAccounts: boolean; hostServers: boolean }): string {
  const listed = given.map(({ name }) => {
    const found = serviceByName(name)
    if (!found) return null
    const { connector, service } = found
    const login = person && usableLogin(connector, person.userId)
    const off = sessionId !== null && isOff(sessionId, connector.id)
    const consent = sessionId !== null && person ? [consentOf(sessionId, person.userId), seenBeside(sessionId, person.userId)] : null
    return [name, connector.tools, off, consent, knownTools(connector, service.slug, login)]
  })
  return createHash("sha256").update(JSON.stringify([listed, host])).digest("hex").slice(0, 16)
}

/** What an agent another process runs for this server is launched with: everything but `bind`, which stays here. */
export type RelayedConnections = Omit<AgentConnections, "bind">

/** In a worker that runs agents for a server: what that server sent with the start or send at hand. */
let relayed: AsyncLocalStorage<RelayedConnections | null> | null = null

/**
 * Make this process a worker's: from now on an agent launches with what the
 * server relays with each start or send, and the returned function runs one
 * with it. The server binds the bearer to the session as the worker reports it.
 */
export function relayConnections(): <T>(given: RelayedConnections | null, work: () => T) => T {
  const store = new AsyncLocalStorage<RelayedConnections | null>()
  relayed = store
  return (given, work) => store.run(given, work)
}

/** What a worker is sent for an agent's start or send: its connections less `bind`, which stays here. */
export function relayable(connections: AgentConnections | null): RelayedConnections | null {
  if (!connections) return null
  const { bind: _bind, ...given } = connections
  return given
}

/**
 * The MCP servers an agent about to start or resume gets; null leaves it what
 * the host set up. `sessionId` is null for a session without an id yet. While
 * the gateway is closed the agent gets none, but the host's own accounts and
 * MCP servers stay as closed as the readable setup, or an unreadable one, says.
 */
export function connectionsForAgent(_agent: AgentKind, sessionId: string | null): AgentConnections | null {
  if (relayed) {
    const given = relayed.getStore() ?? null
    return given && { ...given, bind: () => {} }
  }
  const port = serverPort()
  const hostAccess = currentHostAccess()
  const host = { hostAccounts: hostAccess.accounts === "everyone", hostServers: hostAccess.servers === "everyone" }
  const gateway = port !== null && connectionsOpen() && listConnectors().length > 0
  if (!gateway && host.hostAccounts && host.hostServers) return null

  const directory = connectionsDirectory()
  const ownerId = sessionId === null ? null : directory.session(sessionId)?.ownerId ?? null
  const owner = ownerId === null ? null : directory.person(ownerId)
  const caller = launchCaller()
  const people = [caller, owner].filter((person): person is ConnectionPerson => person !== null)

  const bearer = sessionId === null ? pendingToken() : tokenFor(sessionId)
  const given = gateway && port !== null ? servers(people, port) : []
  return {
    servers: given,
    bearer,
    ...host,
    revision: revisionOf(sessionId, given, caller ?? owner, host),
    bind(startedId) {
      if (sessionOfToken.get(bearer) !== PENDING) return
      sessionOfToken.set(bearer, keyOf(startedId))
      tokenOfSession.set(keyOf(startedId), bearer)
    },
  }
}
