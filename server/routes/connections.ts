import type { IncomingMessage, ServerResponse } from "node:http"
import { AGENT_KINDS, descriptorFor } from "../../shared/session/agent-descriptors"
import { runtimeForSession } from "../agents/runtimes"
import { sendJson, type Middleware, type UseFn } from "../http"
import { ErrorCodes, RouteError } from "../lib/routeError"
import { answeringRefusals, invalidRequest, pathSegments, readObjectBody } from "../lib/routeRequests"
import { hasTrustedMutationSource } from "../security"
import { EXPECTED_ACCOUNT_HEADER } from "../../shared/contracts/identity"
import { accessAtLeast } from "../../shared/contracts/sessionAccess"
import type {
  AdminConnector,
  AdminConnectionsResponse,
  ConnectionStatus,
  Connector,
  ConnectorToolsResponse,
  FinishSignInResponse,
  MyConnection,
  MyConnectionsResponse,
  SessionConnectionsResponse,
  SignInApp,
  SignInStart,
} from "../../shared/contracts/connections"
import { accessLevelOf, authorizeSession, markDecided } from "../edition"
import { isReadOnly } from "../connections/calls"
import { sendCallbackPage, sendNoticePage } from "../connections/callbackPage"
import { newConnector, patchedConnector, readHostAccess } from "../connections/definitions"
import { connectionsClosedMessage } from "../connections/lifecycle"
import { connectionsDirectory, type ConnectionEventData, type ConnectionPerson } from "../connections/directory"
import { handleGatewayRequest } from "../connections/gateway"
import { presetById, PRESETS } from "../connections/presets"
import {
  appsChanged,
  connectionChanged,
  connectionsOpen,
  currentVault,
  forgetTools,
  learnTools,
  listApps,
  ownerFor,
  peopleConnected,
  setupProblem,
  statusOf,
  toolsOf,
  vaultConnector,
} from "../connections/service"
import { attemptOf, callbackUrl, cancelAttempts, claimAttempt, endAttempt, recordAttempt, startLink } from "../connections/signIns"
import {
  addConnector,
  changeConnector,
  connectorById,
  currentHostAccess,
  isOff,
  listConnectors,
  mayUse,
  NameTakenError,
  removeConnector,
  saveHostAccess,
  switchConnector,
} from "../connections/store"
import { VaultError, type CredentialOwner, type VaultErrorCode } from "../connections/vault/types"

/**
 * Connections: everyone's own accounts, the admin's setup, a session's
 * switches, and what providers and agents call. Who the caller is and what
 * they may do, the running edition's connections directory says.
 */

/**
 * Whom the request acts for: core's sign-in, or the edition's, admitted nobody
 * else to these routes. A form that names the account it was opened as gets
 * nothing done for another one.
 */
function callerOf(req: IncomingMessage): ConnectionPerson {
  const caller = connectionsDirectory().caller(req)
  if (!caller) throw new RouteError(401, ErrorCodes.UNAUTHORIZED, "Authentication required")
  const expected = req.headers[EXPECTED_ACCOUNT_HEADER]
  if (typeof expected === "string" && expected !== caller.userId) {
    throw new RouteError(409, "ACCOUNT_CHANGED", "This browser is signed in as someone else since you opened this, so nothing was saved. Try again.")
  }
  return caller
}

function requireAdmin(req: IncomingMessage): ConnectionPerson {
  const caller = callerOf(req)
  if (!connectionsDirectory().administers(caller)) throw new RouteError(403, ErrorCodes.FORBIDDEN, "Admin access required")
  return caller
}

/** What the caller did, for an edition that keeps a record of it. */
function record<A extends keyof ConnectionEventData>(req: IncomingMessage, action: A, data: ConnectionEventData[A], by = connectionsDirectory().caller(req)): void {
  connectionsDirectory().recordEvent(req, by, action, data)
}

const VAULT_REFUSALS: Record<VaultErrorCode, number> = {
  NOT_CONNECTED: 409,
  EXPIRED: 409,
  BAD_SIGN_IN: 400,
  BAD_REQUEST: 400,
  NO_APP: 409,
  UPSTREAM: 502,
}

/** Run a step that asks the vault, answering its refusals as the route's own. */
async function asking<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step()
  } catch (error) {
    if (error instanceof VaultError) throw new RouteError(VAULT_REFUSALS[error.code], error.code, error.message)
    throw error
  }
}

function notFound(): RouteError {
  return new RouteError(404, ErrorCodes.NOT_FOUND, "That connection does not exist")
}

// ── What everyone sees ───────────────────────────────────────────────

function mine(connector: Connector, userId: string): MyConnection {
  const { id, slug, name, description, presetId, kind, auth, services } = connector
  const preset = presetById(presetId)
  return {
    id, slug, name, description, presetId, kind,
    auth: auth.type,
    services: services.map((service) => ({ slug: service.slug, label: service.label })),
    keyHelp: preset?.auth.type === "key" ? { text: preset.auth.help, url: preset.auth.helpUrl } : null,
    ready: setupProblem(connector) === null,
    status: auth.type === "none"
      ? { state: "connected", account: null, connectedAt: connector.createdAt, problem: null }
      : statusOf(id, ownerFor(connector, userId)),
  }
}

function usableBy(userId: string): Connector[] {
  return listConnectors().filter((connector) => connector.enabled && mayUse(connector, userId))
}

function listMine(req: IncomingMessage, res: ServerResponse): void {
  const caller = callerOf(req)
  sendJson(res, 200, {
    connections: usableBy(caller.userId).map((connector) => mine(connector, caller.userId)),
    manage: connectionsDirectory().administers(caller),
    shared: connectionsDirectory().shared,
  } satisfies MyConnectionsResponse)
}

/** The connector and login a person manages: their own, or the shared one for an admin. */
function managed(req: IncomingMessage, id: string): { connector: Connector; caller: ConnectionPerson; owner: CredentialOwner } {
  const caller = callerOf(req)
  const connector = connectorById(id)
  if (!connector || (!mayUse(connector, caller.userId) && !connectionsDirectory().administers(caller))) throw notFound()
  if (connector.kind === "shared") requireAdmin(req)
  else if (!mayUse(connector, caller.userId)) throw notFound()
  return { connector, caller, owner: ownerFor(connector, caller.userId) }
}

/** `redirectUri` is where the provider sends the browser back to; null while there is nowhere. */
async function startSignIn(redirectUri: string | null, connector: Connector, owner: CredentialOwner, startedBy: string): Promise<SignInStart> {
  const problem = setupProblem(connector)
  if (problem !== null) throw new RouteError(409, "NOT_READY", `${problem}.`)
  if (redirectUri === null) throw new RouteError(409, "NO_PUBLIC_URL", "This server has no public address yet, so nobody can sign in to other services. An admin sets COGPIT_PUBLIC_URL.")
  const { url, state, expiresAt } = await asking(() => currentVault().beginSignIn({ connector: vaultConnector(connector), owner, redirectUri }))
  recordAttempt(state, { connectorId: connector.id, userId: startedBy, expiresAt })
  return { url, expiresAt }
}

/**
 * Whether `userId` may sign in to a connector as things stand: for everyone
 * as an admin, else as someone it is for. Asked again as a login that took a
 * while to arrive is about to be kept.
 */
function maySignIn(connectorId: string, userId: string): boolean {
  const connector = connectorById(connectorId)
  const person = connectionsDirectory().person(userId)
  return connector !== null && person !== null && (connector.kind === "shared" ? connectionsDirectory().administers(person) : mayUse(connector, userId))
}

/** `by` is whoever finished it, or null for a browser not signed in here. */
async function connected(req: IncomingMessage, connector: Connector, owner: CredentialOwner, userId: string, by = connectionsDirectory().caller(req)): Promise<ConnectionStatus> {
  await connectionChanged(connector.id, owner)
  void learnTools(connector, owner)
  record(req, "connection.connect", { connectorId: connector.id, connector: connector.name, login: connector.kind, userId }, by)
  return statusOf(connector.id, owner)
}

async function postSignIn(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const { connector, owner, caller } = managed(req, id)
  if (connector.auth.type !== "oauth") throw invalidRequest("This connection takes a key")
  // The caller signed in here, so the address their browser reached may take the sign-in back.
  sendJson(res, 200, await startSignIn(callbackUrl(req), connector, owner, caller.userId))
}

function postCancelSignIn(req: IncomingMessage, res: ServerResponse, id: string): void {
  cancelAttempts(id, callerOf(req).userId)
  sendJson(res, 200, { ok: true })
}

async function postKey(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const { key } = await readObjectBody(req)
  const { connector, owner, caller } = managed(req, id)
  if (connector.auth.type !== "key") throw invalidRequest("This connection has no key")
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(key.trim())) throw invalidRequest("Paste the key")
  await asking(() => currentVault().saveKey(vaultConnector(connector), owner, key.trim(), () => maySignIn(connector.id, caller.userId)))
  sendJson(res, 200, await connected(req, connector, owner, caller.userId))
}

async function endLogin(req: IncomingMessage, connector: Connector, owner: CredentialOwner): Promise<void> {
  await asking(() => currentVault().disconnect(connector.id, owner))
  await connectionChanged(connector.id, owner)
  record(req, "connection.disconnect", {
    connectorId: connector.id,
    connector: connector.name,
    login: connector.kind,
    ...(owner.type === "user" && { userId: owner.userId }),
  })
}

async function postDisconnect(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const { connector, owner } = managed(req, id)
  await endLogin(req, connector, owner)
  sendJson(res, 200, statusOf(connector.id, owner))
}

async function showTools(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const { userId } = requireAdmin(req)
  const connector = connectorById(id)
  if (!connector) throw notFound()
  const owner = ownerFor(connector, userId)
  const usable = statusOf(id, owner).state === "connected" ? owner : null
  const tools = await Promise.all(connector.services.map(async ({ slug }) => (
    (await toolsOf(connector, slug, usable).catch(() => null) ?? []).map((tool) => ({
      service: slug,
      name: tool.name,
      title: tool.title ?? (typeof tool.annotations?.title === "string" ? tool.annotations.title : null),
      description: tool.description ?? null,
      readOnly: isReadOnly(tool),
    }))
  )))
  sendJson(res, 200, { tools: tools.flat() } satisfies ConnectorToolsResponse)
}

// ── A session's connections ──────────────────────────────────────────

function queryOf(req: IncomingMessage): URLSearchParams {
  return new URL(req.url || "/", "http://localhost").searchParams
}

/** `supported` is false for an agent Cogpit hands no connections, which then has none to switch. */
function sessionConnections(caller: ConnectionPerson, sessionId: string | null, canSwitch: boolean, supported = true): SessionConnectionsResponse {
  const { userId } = caller
  return {
    connections: supported ? usableBy(userId).map((connector) => ({ ...mine(connector, userId), on: sessionId === null || !isOff(sessionId, connector.id) })) : [],
    canSwitch: supported && canSwitch,
    manage: connectionsDirectory().administers(caller),
  }
}

/** Whether Cogpit hands this agent connections. */
function takesConnections(kind: string | undefined): boolean {
  const known = AGENT_KINDS.find((candidate) => candidate === kind)
  return kind === undefined || (known !== undefined && descriptorFor(known).capabilities.connections)
}

async function showSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const caller = callerOf(req)
  const query = queryOf(req)
  const id = query.get("id")
  if (!id) {
    markDecided(req)
    return sendJson(res, 200, sessionConnections(caller, null, false, takesConnections(query.get("agent") ?? undefined)))
  }
  const session = await authorizeSession(req, res, { sessionId: id }, "view")
  if (session === null) return
  const level = await accessLevelOf(req, session.sessionId)
  const canSwitch = level !== null && accessAtLeast(level, "interact")
  sendJson(res, 200, sessionConnections(caller, session.sessionId, canSwitch, takesConnections(runtimeForSession(session.sessionId)?.kind)))
}

async function putSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { sessionId, connectorId, on } = await readObjectBody(req)
  if (typeof sessionId !== "string" || typeof connectorId !== "string" || typeof on !== "boolean") throw invalidRequest("Name a session, a connection, and whether it is on")
  const session = await authorizeSession(req, res, { sessionId }, "interact")
  if (session === null) return
  const caller = callerOf(req)
  const connector = connectorById(connectorId)
  if (!connector || !mayUse(connector, caller.userId)) throw notFound()
  switchConnector(session.sessionId, connector.id, on)
  sendJson(res, 200, sessionConnections(caller, session.sessionId, true))
}

// ── Admin ────────────────────────────────────────────────────────────

function adminView(connector: Connector): AdminConnector {
  return {
    ...connector,
    shared: connector.kind === "shared" ? statusOf(connector.id, { type: "team" }) : null,
    people: connector.kind === "personal" ? peopleConnected(connector.id) : [],
    setupProblem: setupProblem(connector),
  }
}

function adminOverview(req: IncomingMessage): AdminConnectionsResponse {
  return {
    connectors: listConnectors().map(adminView),
    apps: listApps(),
    presets: [...PRESETS],
    hostAccess: currentHostAccess(),
    callbackUrl: callbackUrl(req),
  }
}

async function postConnector(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const caller = requireAdmin(req)
  const body = await readObjectBody(req)
  const input = newConnector(body, caller.userId)
  const connector = await addConnector(input)
  if (connector === null) throw new RouteError(409, ErrorCodes.CONFLICT, "There are too many connections. Remove one first.")
  record(req, "connection.add", settingsOf(connector))
  if (connector.kind === "shared" && connector.auth.type === "key" && typeof body.key === "string" && body.key.trim() !== "") {
    const owner: CredentialOwner = { type: "team" }
    const key = body.key.trim()
    // The connector stays when its key does not work: the form asks for another.
    await asking(() => currentVault().saveKey(vaultConnector(connector), owner, key, () => maySignIn(connector.id, caller.userId)))
    await connected(req, connector, owner, caller.userId)
  }
  void learnTools(connector, null)
  sendJson(res, 201, adminView(connector))
}

/** What a record keeps of a connector: who may do what, and where it goes. */
function settingsOf(connector: Connector) {
  const { id, name, kind, audience, tools, services, enabled } = connector
  return { connectorId: id, connector: name, login: kind, audience, tools, urls: services.map(({ url }) => url), enabled }
}

async function patchConnector(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  requireAdmin(req)
  const patch = await readObjectBody(req)
  const changed = await changeConnector(id, (connector) => patchedConnector(connector, patch)).catch((error: unknown) => {
    throw error instanceof NameTakenError ? new RouteError(409, ErrorCodes.CONFLICT, `${error.message}. Rename the other one or choose other services.`) : error
  })
  if (!changed) throw notFound()
  // Whoever may no longer use it keeps no login to it, one that is only just landing included.
  const held = new Set(peopleConnected(id).map(({ userId }) => userId))
  const everyone = new Set([...connectionsDirectory().people().map(({ userId }) => userId), ...held])
  for (const userId of changed.kind === "personal" && patch.audience !== undefined ? everyone : []) {
    if (mayUse(changed, userId)) continue
    if (held.has(userId)) await endLogin(req, changed, { type: "user", userId })
    else await asking(() => currentVault().disconnect(id, { type: "user", userId }))
  }
  if (patch.services !== undefined) {
    forgetTools(id)
    void learnTools(changed, null)
  }
  record(req, "connection.change", settingsOf(changed))
  sendJson(res, 200, adminView(changed))
}

async function deleteConnector(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  requireAdmin(req)
  const connector = connectorById(id)
  if (!connector) throw notFound()
  // Its logins go first: a connector without them can be removed again, logins without it could not.
  await asking(() => currentVault().forget({ connectorId: id }))
  await removeConnector(id)
  forgetTools(id)
  await connectionChanged(id, { type: "team" })
  record(req, "connection.remove", { connectorId: id, connector: connector.name })
  sendJson(res, 200, { ok: true })
}

async function postPersonDisconnect(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  requireAdmin(req)
  const { userId } = await readObjectBody(req)
  const connector = connectorById(id)
  if (!connector || connector.kind !== "personal") throw notFound()
  if (typeof userId !== "string") throw invalidRequest("Name a person")
  await endLogin(req, connector, { type: "user", userId })
  sendJson(res, 200, adminView(connector))
}

async function putApp(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  requireAdmin(req)
  const { provider, label, clientId, clientSecret } = await readObjectBody(req)
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw invalidRequest("That is not a valid app id")
  if (provider !== null && provider !== "google" && provider !== "slack") throw invalidRequest("Unknown provider")
  if (typeof label !== "string" || label.trim() === "" || label.length > 60) throw invalidRequest("Give it a name")
  if (typeof clientId !== "string" || !/^[\x21-\x7e]{1,512}$/.test(clientId.trim())) throw invalidRequest("Paste the client ID")
  if (clientSecret !== undefined && (typeof clientSecret !== "string" || !/^[\x21-\x7e]{1,512}$/.test(clientSecret.trim()))) throw invalidRequest("Paste the client secret")
  const app: SignInApp = await asking(() => currentVault().saveApp({
    id,
    provider,
    label: label.trim(),
    clientId: clientId.trim(),
    ...(typeof clientSecret === "string" && { clientSecret: clientSecret.trim() }),
  }))
  await appsChanged()
  // Connections added before their app existed take it.
  for (const connector of listConnectors()) {
    const preset = presetById(connector.presetId)
    if (connector.auth.type !== "oauth" || connector.auth.appId !== null || preset?.auth.type !== "oauth" || preset.auth.provider !== provider || provider === null) continue
    await changeConnector(connector.id, (current) => patchedConnector(current, { appId: id }))
  }
  record(req, "connection.app_save", { appId: id, provider, clientId: app.clientId })
  sendJson(res, 200, app)
}

async function deleteApp(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  requireAdmin(req)
  const user = listConnectors().find(({ auth }) => auth.type === "oauth" && auth.appId === id)
  if (user) throw new RouteError(409, ErrorCodes.CONFLICT, `${user.name} signs in with it. Remove that connection or give it another app first.`)
  await asking(() => currentVault().removeApp(id))
  await appsChanged()
  record(req, "connection.app_remove", { appId: id })
  sendJson(res, 200, { ok: true })
}

async function putHostAccess(req: IncomingMessage, res: ServerResponse): Promise<void> {
  requireAdmin(req)
  const next = readHostAccess(await readObjectBody(req))
  const from = currentHostAccess()
  await saveHostAccess(next)
  record(req, "connection.host_access", { from: { ...from }, to: { ...next } })
  sendJson(res, 200, next)
}

// ── Providers and agents ─────────────────────────────────────────────

/** GET /start/:token — a sign-in link from a card, which needs no sign-in here to open. */
async function followStartLink(res: ServerResponse, token: string): Promise<void> {
  const link = startLink(token)
  const connector = link && connectorById(link.connectorId)
  if (!link || !connector || connector.kind !== "personal" || !connectionsDirectory().person(link.userId) || !mayUse(connector, link.userId)) {
    return sendNoticePage(res, 410, "This link has run out", "Open Connections in Cogpit and connect from there.")
  }
  try {
    const { url } = await startSignIn(link.redirectUri, connector, { type: "user", userId: link.userId }, link.userId)
    res.writeHead(302, { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
    res.end()
  } catch (error) {
    if (!(error instanceof RouteError)) throw error
    sendNoticePage(res, error.status, `${connector.name} cannot be connected now`, error.message)
  }
}

function failed(message: string): FinishSignInResponse {
  return { result: "failed", message }
}

async function finishSignIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hasTrustedMutationSource(req)) return sendJson(res, 403, failed("Start again from Connections."))
  const { state, code, error, iss, confirmed } = await readObjectBody(req)
  const attempt = typeof state === "string" ? attemptOf(state) : null
  const connector = attempt && connectorById(attempt.connectorId)
  if (typeof state !== "string" || !attempt || !connector) return sendJson(res, 200, failed("This sign-in has run out. Start again from Connections."))

  // Whoever started it, as they stand now: what they may do is asked again, however long the provider took.
  const directory = connectionsDirectory()
  const starter = directory.person(attempt.userId)
  if (!starter || !maySignIn(connector.id, starter.userId)) return sendJson(res, 200, failed("This account can no longer set up the connection."))
  const owner = ownerFor(connector, starter.userId)
  const name = directory.nameOf(starter.userId)
  // The account signed in to this browser; none in a browser that never signed in here, as a system browser may not have.
  const here = directory.signedIn(req)
  if (here && here.userId !== starter.userId) {
    return sendJson(res, 200, failed(`${name} started this sign-in, but this browser is signed in to Cogpit as ${directory.nameOf(here.userId)}. Nothing was connected.`))
  }
  if (!here && confirmed !== true) return sendJson(res, 200, { result: "confirm", connector: connector.name, person: name } satisfies FinishSignInResponse)

  if (!claimAttempt(state)) return sendJson(res, 200, failed("This sign-in is already being finished in another tab."))
  try {
    const stored = await currentVault().finishSignIn({
      state,
      ...(typeof code === "string" && { code }),
      ...(typeof error === "string" && { error }),
      ...(typeof iss === "string" && { iss }),
    }, () => attemptOf(state) !== null && maySignIn(connector.id, starter.userId))
    // A browser signed in here is who finished it; otherwise a record says only whose sign-in an unnamed browser finished.
    await connected(req, connector, owner, starter.userId, here)
    sendJson(res, 200, { result: "connected", connector: connector.name, account: stored.account } satisfies FinishSignInResponse)
  } catch (cause) {
    if (!(cause instanceof VaultError)) throw cause
    await connectionChanged(connector.id, owner)
    sendJson(res, 200, failed(cause.message))
  } finally {
    endAttempt(state)
  }
}

// ── Routing ──────────────────────────────────────────────────────────

type Route = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void

function adminRoute(method: string | undefined, [id, action, ...more]: string[]): Route | null {
  if (more.length > 0) return null
  if (id === undefined) {
    if (method === "GET") return (req, res) => { requireAdmin(req); sendJson(res, 200, adminOverview(req)) }
    return method === "POST" ? postConnector : null
  }
  if (action === "disconnect") return method === "POST" ? (req, res) => postPersonDisconnect(req, res, id) : null
  if (action !== undefined) return null
  if (method === "PATCH") return (req, res) => patchConnector(req, res, id)
  return method === "DELETE" ? (req, res) => deleteConnector(req, res, id) : null
}

function ownRoute(method: string | undefined, [id, action, ...more]: string[]): Route | null {
  if (id === undefined) return method === "GET" ? listMine : null
  if (more.length > 0) return null
  if (action === "tools") return method === "GET" ? (req, res) => showTools(req, res, id) : null
  if (method !== "POST") return null
  if (action === "sign-in") return (req, res) => postSignIn(req, res, id)
  if (action === "cancel-sign-in") return (req, res) => postCancelSignIn(req, res, id)
  if (action === "key") return (req, res) => postKey(req, res, id)
  return action === "disconnect" ? (req, res) => postDisconnect(req, res, id) : null
}

function routeFor(method: string | undefined, segments: string[]): Route | null {
  const [section, ...rest] = segments
  switch (section) {
    case "mcp":
      return rest.length === 1 ? (req, res) => handleGatewayRequest(req, res, rest[0]!) : null
    case "start":
      return rest.length === 1 && method === "GET" ? (_req, res) => followStartLink(res, rest[0]!) : null
    case "callback":
      if (rest.length > 0) return null
      if (method === "GET") return (_req, res) => sendCallbackPage(res)
      return method === "POST" ? finishSignIn : null
    case "session":
      if (rest.length > 0) return null
      if (method === "GET") return showSession
      return method === "PUT" ? putSession : null
    case "admin":
      return adminRoute(method, rest)
    case "apps":
      if (rest.length !== 1) return null
      if (method === "PUT") return (req, res) => putApp(req, res, rest[0]!)
      return method === "DELETE" ? (req, res) => deleteApp(req, res, rest[0]!) : null
    case "host-access":
      return rest.length === 0 && method === "PUT" ? putHostAccess : null
    default:
      return ownRoute(method, segments)
  }
}

/** Everything below the mount, for core's `/api/connections` and any other path an edition serves it at. */
export const connectionRoutes: Middleware = answeringRefusals(async (req, res, next) => {
  const segments = pathSegments(req.url)
  const route = segments && routeFor(req.method, segments)
  if (!route) return next()
  // Closed at boot, which the log explains: every route says why.
  if (!connectionsOpen()) throw new RouteError(503, "CONNECTIONS_UNAVAILABLE", connectionsClosedMessage())
  await route(req, res)
})

export function registerConnectionRoutes(use: UseFn): void {
  use("/api/connections", connectionRoutes)
}
