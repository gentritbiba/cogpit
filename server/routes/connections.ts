import type { IncomingMessage, ServerResponse } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { AGENT_KINDS, descriptorFor } from "../../shared/session/agent-descriptors"
import { runtimeForSession } from "../agents/runtimes"
import { readBinaryBody, readJsonBody, sendJson, type Middleware, type UseFn } from "../http"
import { asRecord } from "../../shared/objects"
import { ErrorCodes, RouteError } from "../lib/routeError"
import { answeringRefusals, invalidRequest, pathSegments, readObjectBody } from "../lib/routeRequests"
import { cookieValue, hasTrustedMutationSource, isTrustedDirectLocalRequest, requestOrigin, requestUsesHttps } from "../security"
import { SERVICE_RETURN_PATH } from "../../shared/contracts/connections"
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
  SignInOutcome,
  SignInServiceSetting,
  SignInStart,
} from "../../shared/contracts/connections"
import { accessLevelOf, authorizeSession, markDecided } from "../edition"
import { isReadOnly } from "../connections/calls"
import { sendCallbackPage, sendCodePage, sendConfirmPage, sendNoticePage } from "../connections/callbackPage"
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
  signInPageName,
  signInServiceFor,
  statusOf,
  toolsOf,
  vaultConnector,
} from "../connections/service"
import { defaultSignInService, readServiceUrl, signInServiceSetting } from "../connections/signInService"
import {
  attemptOf,
  callbackUrl,
  cancelAttempt,
  cancelAttempts,
  cardLinkFor,
  claimAttempt,
  claimWait,
  confirmationFor,
  endAttempt,
  failAttempt,
  failLink,
  giveProof,
  isLinkAttempt,
  markAnswered,
  outcomeOf,
  proofOf,
  recordAttempt,
  signInUrlOf,
  stalledReturns,
  startLink,
  succeedAttempt,
  takeConfirmation,
  untilChanged,
  wrongCode,
} from "../connections/signIns"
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
  saveSignInService,
  switchConnector,
} from "../connections/store"
import { GOOGLE_ISSUER } from "../connections/vault/providers"
import { serviceName } from "../connections/vault/signInService"
import { forPerson, VaultError, type CredentialOwner, type SignInReturn, type VaultErrorCode } from "../connections/vault/types"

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
    if (error instanceof VaultError) throw new RouteError(VAULT_REFUSALS[error.code], error.code, forPerson(error))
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

/**
 * Where a browser on this server's own computer, as `req`'s is, takes the
 * sign-in service's handle back to. Null for one that reached this server from
 * elsewhere: its person types the code Google's page shows into Cogpit instead.
 */
function serviceReturnFor(req: IncomingMessage, handoff: "code" | undefined): string | null {
  // Through a proxy, a tunnel or the hub, this server's loopback may not be the browser's: a code is certain to work.
  if (handoff === "code" || !isTrustedDirectLocalRequest(req)) return null
  const origin = requestOrigin(req)
  const url = origin === null ? null : new URL(origin)
  if (!url || url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null
  return `http://${url.hostname}:${url.port || "80"}${SERVICE_RETURN_PATH}`
}

/** Where the provider sends the browser back to: the sign-in service, or `redirectUri` here, which is null while there is nowhere. */
function signInReturn(req: IncomingMessage, connector: Connector, redirectUri: string | null, handoff: "code" | undefined): SignInReturn {
  const service = signInServiceFor(connector)
  if (service !== null) return { type: "service", url: service, back: serviceReturnFor(req, handoff) }
  if (redirectUri === null) throw new RouteError(409, "NO_PUBLIC_URL", "This server has no public address yet, so nobody can sign in to other services. An admin sets COGPIT_PUBLIC_URL.")
  return { type: "callback", redirectUri }
}

interface SignInStarter {
  /** Whom it is for, or the admin who signs in a shared login. */
  userId: string
  /** Who started it, for the record: null for a browser not signed in here. */
  by: ConnectionPerson | null
  /** The card it answers for: the one whose link was followed, or that led to Connections. */
  link: string | null
  /** `code` asks for a code whatever the request, as when coming back did not work. */
  handoff?: "code"
}

/** Starts a sign-in. One a card answers for that cannot even start ends that card's wait too. */
async function startSignIn(req: IncomingMessage, redirectUri: string | null, connector: Connector, owner: CredentialOwner, starter: SignInStarter): Promise<SignInStart> {
  try {
    return await beginFor(req, redirectUri, connector, owner, starter)
  } catch (error) {
    if (starter.link !== null && error instanceof RouteError) failLink(connector.id, starter.userId, starter.link, error.message)
    throw error
  }
}

async function beginFor(req: IncomingMessage, redirectUri: string | null, connector: Connector, owner: CredentialOwner, starter: SignInStarter): Promise<SignInStart> {
  const problem = setupProblem(connector)
  if (problem !== null) throw new RouteError(409, "NOT_READY", `${problem}.`)
  const returnTo = signInReturn(req, connector, redirectUri, starter.handoff)
  const { url, state, expiresAt } = await asking(() => currentVault().beginSignIn({ connector: vaultConnector(connector), owner, returnTo }))
  const handoff = returnTo.type === "service" ? (returnTo.back === null ? "code" : "return") : null
  const ended = recordAttempt(state, { connectorId: connector.id, userId: starter.userId, expiresAt, handoff, link: starter.link, url })
  if (handoff !== null) void claimFromService(req, state, connector, owner, starter, ended, expiresAt)
  return { url, expiresAt, attempt: state, handoff, provider: returnTo.type === "service" ? vaultConnector(connector).provider : null }
}

/** How sentences name the sign-in service a connector signs in through. */
function serviceNameOf(connector: Connector): string {
  const url = signInServiceFor(connector)
  return url === null ? "The sign-in service" : serviceName(url)
}

/** Once Google answered, the proof's arrival wakes the claim: until then it is asked now and then only. */
const ANSWERED_WAIT_MS = 30_000

/**
 * A sign-in through the sign-in service finishes here, as no browser comes back:
 * Google sends it to the service, which holds the answer until this asks with
 * the proof its person brought. It asks until the attempt ends, whether by its
 * answer, a cancel or running out, and at once when the proof arrives.
 */
async function claimFromService(req: IncomingMessage, state: string, connector: Connector, owner: CredentialOwner, starter: SignInStarter, ended: AbortSignal, expiresAt: number): Promise<void> {
  const startedAt = Date.now()
  let busy = 0
  let wait = claimWait(0, 0)
  /** The service is not asked again before this, whatever wakes the claim: it said when. */
  let notBefore = 0
  try {
    for (;;) {
      await untilChanged(state, wait, ended)
      if (notBefore > Date.now()) await delay(notBefore - Date.now(), undefined, { signal: ended, ref: false })
      if (attemptOf(state) === null || !connectionsOpen()) return
      const proof = proofOf(state)
      const claimed = await currentVault().claimSignIn(state, proof ?? "", () => attemptOf(state) !== null && maySignIn(connector.id, starter.userId))
      busy = claimed.status === "busy" ? busy + 1 : 0
      wait = claimWait(Date.now() - startedAt, busy, claimed.status === "busy" ? claimed.retryAfterMs : null)
      notBefore = claimed.status === "busy" ? Date.now() + wait : 0
      // Asked to wait past the sign-in's end: nothing would ever be claimed.
      if (notBefore >= expiresAt) throw new VaultError("UPSTREAM", `${serviceNameOf(connector)} asked to be asked again only after this sign-in runs out. Try again later.`)
      switch (claimed.status) {
        case "connected":
          await connected(req, connector, owner, starter.userId, starter.by)
          succeedAttempt(state, claimed.connection.account)
          return
        case "answered":
          markAnswered(state)
          wait = ANSWERED_WAIT_MS
          break
        case "wrong":
          if (proof !== null) wrongCode(state, proof)
          wait = ANSWERED_WAIT_MS
          break
      }
      // A proof that came while the claim was out has nothing left to wake it.
      const latest = proofOf(state)
      if (latest !== null && latest !== proof) wait = 0
    }
  } catch (error) {
    if (ended.aborted) return
    if (!(error instanceof VaultError)) console.error("[connections] A sign-in through the sign-in service failed:", error)
    if (error instanceof VaultError) failAttempt(state, error.message, error.detail)
    else failAttempt(state, "Cogpit could not finish this sign-in. Start it again.")
    if (connectionsOpen()) await connectionChanged(connector.id, owner)
  }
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
  // Older clients send no body.
  const { handoff, card } = asRecord(await readJsonBody(req, { allowEmpty: true })) ?? {}
  const { connector, owner, caller } = managed(req, id)
  if (connector.auth.type !== "oauth") throw invalidRequest("This connection takes a key")
  // The caller signed in here, so the address their browser reached may take the sign-in back.
  sendJson(res, 200, await startSignIn(req, callbackUrl(req), connector, owner, {
    userId: caller.userId,
    by: caller,
    link: cardLinkFor(card, connector.id, caller.userId),
    ...(handoff === "code" && { handoff }),
  }))
}

/** How the caller's sign-in `state` to a connector stands, as `SignInOutcome` says. */
function signInOutcome(state: string, of: { connectorId: string; userId: string }): SignInOutcome {
  const outcome = outcomeOf(state, of)
  return {
    connected: outcome?.connected ?? false,
    account: outcome?.account ?? null,
    failed: outcome?.failed ?? null,
    code: outcome?.code ?? null,
  }
}

/** How the caller's latest sign-in to it stands, where no page of Cogpit's says so. */
function showSignIn(req: IncomingMessage, res: ServerResponse, id: string): void {
  const { connector, caller } = managed(req, id)
  sendJson(res, 200, signInOutcome(queryOf(req).get("attempt") ?? "", { connectorId: connector.id, userId: caller.userId }))
}

/** A completion code as its person typed it, in any case and with any separator; null for anything else. */
function readCompletionCode(value: unknown): string | null {
  if (typeof value !== "string") return null
  const code = value.toUpperCase().replace(/[^A-Z0-9]/g, "")
  return /^[A-Z0-9]{6}$/.test(code) ? code : null
}

function codeAsk(connector: Connector): string {
  return `Enter the six letters and digits ${signInPageName(connector)}'s page shows`
}

/** POST /:id/sign-in/code — the code the provider's page showed, for one of the caller's sign-ins to it that waits for one. */
async function postSignInCode(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const { attempt, code } = await readObjectBody(req)
  const { connector, caller } = managed(req, id)
  const proof = readCompletionCode(code)
  if (proof === null) throw invalidRequest(codeAsk(connector))
  const theirs = typeof attempt === "string" && outcomeOf(attempt, { connectorId: connector.id, userId: caller.userId })?.live === true
  if (!theirs || !giveProof(attempt, proof, "code")) throw new RouteError(409, "NO_SIGN_IN", "This sign-in does not wait for a code now. Connect again.")
  sendJson(res, 200, { ok: true })
}

type Settled =
  | { result: "connected" }
  | { result: "failed"; message: string }
  /** The code typed was not the sign-in's: it waits for another. */
  | { result: "wrong" }
  /** Cancelled, or run out. */
  | { result: "over" }
  /** Not yet, after waiting a while. */
  | { result: "waiting" }

/** How long a page that gave the proof waits to say how the sign-in ended. */
const SETTLE_MS = 20_000

/** How the sign-in `state`, of `of`, stands once the proof given for it was tried, as soon as that is known. */
async function settled(state: string, of: { connectorId: string; userId: string }): Promise<Settled> {
  const until = Date.now() + SETTLE_MS
  for (;;) {
    const outcome = outcomeOf(state, of)
    if (outcome === null) return { result: "over" }
    if (outcome.connected) return { result: "connected" }
    if (outcome.failed !== null) return { result: "failed", message: outcome.failed }
    if (!outcome.live) return { result: "over" }
    if (outcome.code === "wrong") return { result: "wrong" }
    const left = until - Date.now()
    if (left <= 0) return { result: "waiting" }
    await untilChanged(state, left, new AbortController().signal)
  }
}

function sendSettledPage(res: ServerResponse, connector: Connector, outcome: Exclude<Settled, { result: "wrong" }>): void {
  switch (outcome.result) {
    case "connected": return sendNoticePage(res, 200, `${connector.name} is connected`, "You can close this tab and go back to Cogpit.")
    case "failed": return sendNoticePage(res, 200, "Not connected", outcome.message)
    case "over": return sendNoticePage(res, 410, "This sign-in is over", "Start it again from Connections in Cogpit.")
    case "waiting": return sendNoticePage(res, 202, "Almost done", "Cogpit is still finishing the sign-in. Go back to Cogpit to see when it is connected.")
  }
}

const HANDOFF = /^[A-Za-z0-9_-]{43}$/

/**
 * GET /service-return — a browser on this computer, sent back by the sign-in
 * service with the one-time handle that hands its sign-in over. Only a browser
 * on the computer that started it can bring it here: nothing else is heard.
 */
async function serviceReturn(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isTrustedDirectLocalRequest(req)) {
    return sendNoticePage(res, 403, "Nothing to finish here", "Only this computer's own browser finishes a sign-in here. Start it again from Connections.")
  }
  const query = queryOf(req)
  const id = query.get("id") ?? ""
  const handle = query.get("handle") ?? ""
  const attempt = HANDOFF.test(id) && HANDOFF.test(handle) ? attemptOf(id) : null
  const connector = attempt && connectorById(attempt.connectorId)
  if (!attempt || !connector || !giveProof(id, handle, "return")) {
    return sendNoticePage(res, 410, "Nothing to finish here", "This Cogpit did not start this sign-in, or it is over. Start it again from Connections.")
  }
  const outcome = await settled(id, attempt)
  sendSettledPage(res, connector, outcome.result === "wrong" ? { result: "over" } : outcome)
}

/**
 * The sign-in `attempt` the caller cancelled, of theirs to this connector
 * alone, answered with how it stands after: one that already ended stays as it
 * ended. Every one of theirs to it for a client that names none.
 */
async function postCancelSignIn(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const body = asRecord(await readJsonBody(req, { allowEmpty: true })) ?? {}
  const { userId } = callerOf(req)
  if (body.attempt === undefined) {
    cancelAttempts(id, userId)
    return sendJson(res, 200, { ok: true })
  }
  if (typeof body.attempt !== "string") throw invalidRequest("Name the sign-in to cancel")
  const of = { connectorId: id, userId }
  cancelAttempt(body.attempt, of)
  sendJson(res, 200, signInOutcome(body.attempt, of))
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
    signInService: signInServiceSetting(),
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

/** Sign-ins started from now on go there; those under way and every login made keep the service they began with. */
async function putSignInService(req: IncomingMessage, res: ServerResponse): Promise<void> {
  requireAdmin(req)
  const { url } = await readObjectBody(req)
  if (typeof url !== "string") throw invalidRequest("Enter the sign-in service's address")
  const chosen = url.trim() === "" ? null : readServiceUrl(url)
  if (url.trim() !== "" && chosen === null) throw invalidRequest("Enter the service's address alone, such as https://auth.example.com")
  const from = signInServiceSetting().url
  await saveSignInService(chosen === defaultSignInService() ? null : chosen)
  const saved = signInServiceSetting()
  record(req, "connection.sign_in_service", { from, to: saved.url })
  sendJson(res, 200, saved satisfies SignInServiceSetting)
}

// ── Providers and agents ─────────────────────────────────────────────

const CONFIRMATION_MAX_AGE_S = 30 * 60
const MAX_LINK_FORM_BODY = 1024

/** One card link's: two cards open at once keep theirs apart. */
function confirmationCookieName(token: string): string {
  return `cogpit_connect_${token}`
}

/**
 * The cookie that ties a page of one card link to the browser it was shown in;
 * an empty value clears it. Without a Path it is the browser's default, the
 * address the link was opened at, whatever a proxy put in front of it.
 */
function confirmationCookie(req: IncomingMessage, token: string, value: string): string {
  const maxAge = value === "" ? 0 : CONFIRMATION_MAX_AGE_S
  return `${confirmationCookieName(token)}=${value}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${requestUsesHttps(req) ? "; Secure" : ""}`
}

/** A form a link page posted back, or null for one too large to be one. */
async function readLinkForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  try {
    return new URLSearchParams((await readBinaryBody(req, { maxBytes: MAX_LINK_FORM_BODY })).toString("utf-8"))
  } catch {
    return null
  }
}

/** Whether this browser posted, from this server's own page, the link's confirmation its cookie also holds. Spends it either way. */
function confirmedHere(req: IncomingMessage, token: string, posted: string | null): boolean {
  if (!hasTrustedMutationSource(req) || posted === null) return false
  return posted === cookieValue(req, confirmationCookieName(token)) && takeConfirmation(token, posted)
}

/** A new confirmation for one card link, in a cookie of this browser's and on the page. */
function newConfirmation(req: IncomingMessage, res: ServerResponse, token: string): string {
  const confirmation = confirmationFor(token)
  res.setHeader("Set-Cookie", confirmationCookie(req, token, confirmation))
  return confirmation
}

/** The page of a card link's sign-in `attempt`, whose person types the code Google shows: the way to Google, and the form for the code. */
function showCodePage(req: IncomingMessage, res: ServerResponse, token: string, connector: Connector, attempt: string, problem: string | null): void {
  const signInUrl = signInUrlOf(attempt)
  if (signInUrl === null) return sendSettledPage(res, connector, { result: "over" })
  sendCodePage(res, {
    heading: `Connect ${connector.name}`,
    provider: signInPageName(connector),
    signInUrl,
    attempt,
    confirmation: newConfirmation(req, res, token),
    problem,
  })
}

/**
 * Starts the link's sign-in: on to Google for a browser on this computer, else
 * the page that takes the code. One whose browser reached Google but never came
 * back, as when it would not go to this computer's address, goes on with a code.
 */
async function startFromLink(req: IncomingMessage, res: ServerResponse, token: string, link: NonNullable<ReturnType<typeof startLink>>, connector: Connector, by: ConnectionPerson | null, status: 302 | 303): Promise<void> {
  try {
    // Cancelled as from Connections, so a late handle finishes none of them, and the new one asks for a code.
    const stalled = stalledReturns(token)
    for (const state of stalled) cancelAttempt(state, { connectorId: connector.id, userId: link.userId })
    const { url, attempt, handoff } = await startSignIn(req, link.redirectUri, connector, { type: "user", userId: link.userId }, {
      userId: link.userId,
      by,
      link: token,
      ...(stalled.length > 0 && { handoff: "code" as const }),
    })
    if (handoff === "code") return showCodePage(req, res, token, connector, attempt, null)
    res.writeHead(status, { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
    res.end()
  } catch (error) {
    if (!(error instanceof RouteError)) throw error
    sendNoticePage(res, error.status, `${connector.name} cannot be connected now`, error.message)
  }
}

/**
 * GET or POST /start/:token — a card's link, which needs no sign-in here to
 * open. Through the sign-in service no page here sees the browser again, so a
 * browser not signed in as the person it is for confirms first, by a form it
 * posts back. One on another computer than this server's then types the code
 * Google's page shows into a page of this server's, which posts the same way.
 */
async function followStartLink(req: IncomingMessage, res: ServerResponse, token: string, posted: boolean): Promise<void> {
  const link = startLink(token)
  const connector = link && connectorById(link.connectorId)
  const directory = connectionsDirectory()
  if (!link || !connector || connector.kind !== "personal" || !directory.person(link.userId) || !mayUse(connector, link.userId)) {
    return sendNoticePage(res, 410, "This link has run out", "Open Connections in Cogpit and connect from there.")
  }
  const here = directory.signedIn(req)
  const service = signInServiceFor(connector)
  if (service === null) {
    if (posted) return sendNoticePage(res, 400, "Nothing to confirm", "Open the link from the card again.")
    return startFromLink(req, res, token, link, connector, here, 302)
  }
  const name = directory.nameOf(link.userId)
  if (here && here.userId !== link.userId) {
    return sendNoticePage(res, 409, "Not connected", `${name} started this sign-in, but this browser is signed in to Cogpit as ${directory.nameOf(here.userId)}. Nothing was connected.`)
  }
  if (!posted) {
    if (here) return startFromLink(req, res, token, link, connector, here, 302)
    return sendConfirmPage(res, {
      heading: `Connect ${connector.name} for ${name}?`,
      detail: `Only go on if you are ${name}. Their Cogpit agents will use the account you sign in with.`,
      label: `I am ${name}, sign in`,
      confirmation: newConfirmation(req, res, token),
      onward: [service, GOOGLE_ISSUER],
    })
  }
  const form = await readLinkForm(req)
  if (!confirmedHere(req, token, form?.get("confirmation") ?? null)) {
    res.setHeader("Set-Cookie", confirmationCookie(req, token, ""))
    return sendNoticePage(res, 403, "Not connected", "Open the link from the card again, in this browser, and go on from there.")
  }
  const typed = form?.get("code")
  if (typed === null || typed === undefined) return startFromLink(req, res, token, link, connector, here, 303)

  const state = form?.get("attempt") ?? ""
  if (!isLinkAttempt(state, token)) return sendSettledPage(res, connector, { result: "over" })
  const proof = readCompletionCode(typed)
  if (proof === null) return showCodePage(req, res, token, connector, state, `${codeAsk(connector)}.`)
  if (!giveProof(state, proof, "code")) return sendSettledPage(res, connector, { result: "over" })
  const outcome = await settled(state, { connectorId: connector.id, userId: link.userId })
  if (outcome.result === "wrong") return showCodePage(req, res, token, connector, state, "That code is not right. Check it and enter it again.")
  sendSettledPage(res, connector, outcome)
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
  // Its answer is the sign-in service's to hand over, to this server alone.
  if (attempt.handoff !== null) return sendJson(res, 200, failed("This sign-in finishes in Cogpit by itself. Go back to Cogpit."))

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
    succeedAttempt(state, stored.account)
    sendJson(res, 200, { result: "connected", connector: connector.name, account: stored.account } satisfies FinishSignInResponse)
  } catch (cause) {
    if (!(cause instanceof VaultError)) throw cause
    failAttempt(state, cause.message, cause.detail)
    await connectionChanged(connector.id, owner)
    sendJson(res, 200, failed(forPerson(cause)))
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
  if (action === "sign-in" && more.length === 1 && more[0] === "code") return method === "POST" ? (req, res) => postSignInCode(req, res, id) : null
  if (more.length > 0) return null
  if (action === "tools") return method === "GET" ? (req, res) => showTools(req, res, id) : null
  if (action === "sign-in" && method === "GET") return (req, res) => showSignIn(req, res, id)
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
    case "service-return":
      return rest.length === 0 && method === "GET" ? serviceReturn : null
    case "start":
      if (rest.length !== 1) return null
      if (method === "GET") return (req, res) => followStartLink(req, res, rest[0]!, false)
      return method === "POST" ? (req, res) => followStartLink(req, res, rest[0]!, true) : null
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
    case "sign-in-service":
      return rest.length === 0 && method === "PUT" ? putSignInService : null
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
