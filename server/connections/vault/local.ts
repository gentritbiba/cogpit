import { randomUUID } from "node:crypto"
import type { SignInApp } from "../../../shared/contracts/connections"
import { RequestError, requestProblem, type Fetch } from "./http"
import { identifiedAccount } from "./identity"
import { createReach, systemNetwork, type Network } from "./network"
import { createOAuth, isHeaderSafe, isSecret, OAuthError, type TokenAnswer } from "./oauth"
import { sameOwner } from "./owners"
import { serviceUrl } from "./providers"
import { createSecretStore, type AppRecord, type Credential, type Grant } from "./secrets"
import { createSignIns, oauthClient, spentState } from "./signIn"
import { createSignInService, serviceName, serviceRefused } from "./signInService"
import { createSmallRequests } from "./smallRequest"
import { createToolLists } from "./toolLists"
import {
  forPerson,
  VaultError,
  type CredentialOwner,
  type Login,
  type LoginHeader,
  type ServiceRefusal,
  type UpstreamTarget,
  type StoredConnection,
  type UpstreamTool,
  type Vault,
  type VaultConnector,
} from "./types"
import { createUpstream, refusalDetail, type UpstreamLimits } from "./upstream"

/** Refreshed this long before it ends, so a call does not start with a token about to. */
const REFRESH_AHEAD_MS = 60_000
/** How long a login's own list of tools is as good as asking again. */
const TOOLS_FRESH_MS = 5 * 60_000
const IDENTIFY_MS = 15_000
/** How long closing waits for services to be told, which is a courtesy. */
const GOODBYE_MS = 8_000
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/
/** Headers the MCP client writes itself. */
const RESERVED_HEADERS = /^(?:host|accept.*|connection|content-.*|transfer-encoding|user-agent|cookie|mcp-.*)$/i

export interface LocalVaultOptions extends Partial<Network> {
  dir: string
  fetch?: Fetch
  now?: () => number
  /** How long, and how much, services are waited for and read. */
  upstreamLimits?: Partial<UpstreamLimits>
}

function storedConnection({ connectorId, owner, state, account, connectedAt, problem }: Credential): StoredConnection {
  return { connectorId, owner, state, account, connectedAt, problem }
}

function signInApp({ id, provider, label, clientId, clientSecret }: AppRecord): SignInApp {
  return { id, provider, label, clientId, hasSecret: clientSecret !== null }
}

function loginHeader(login: Credential["login"]): LoginHeader | null {
  if (login.type === "none") return null
  if (login.type === "key") return { name: login.header, value: `${login.prefix}${login.key}`, secret: login.key }
  return { name: "authorization", value: `Bearer ${login.accessToken}`, secret: login.accessToken }
}

/**
 * A login that never changes. Being tried, it has `trial`: the secrets a
 * refusal's own reason is read without, and who to tell the moment one comes.
 */
function fixedLogin(
  header: LoginHeader | null,
  refused: (said: ServiceRefusal | null) => VaultError,
  trial?: { refusalSecrets: readonly string[]; refusing: () => void },
): Login {
  return { current: async () => header, renew: async () => null, end: async (said) => refused(said ?? null), ...trial }
}

export function createLocalVault({
  dir,
  fetch = globalThis.fetch,
  now = Date.now,
  lookup = systemNetwork.lookup,
  accepts = systemNetwork.accepts,
  connect = systemNetwork.connect,
  holdsCertificate = systemNetwork.holdsCertificate,
  upstreamLimits,
}: LocalVaultOptions): Vault {
  const store = createSecretStore(dir)
  const toolLists = createToolLists(dir)
  const request = createSmallRequests({ accepts, connect, reach: createReach({ lookup, holdsCertificate }) })
  const oauth = createOAuth({ fetch, request, now })
  const upstream = createUpstream({ fetch, now, ...(upstreamLimits && { limits: upstreamLimits }) })
  const service = createSignInService({ request, now })
  const signIns = createSignIns({ oauth, service, store, now })
  const refreshing = new Map<string, Promise<void>>()
  /** Lists asked for with one login, by its id and the address. */
  const freshTools = new Map<string, { until: number; tools: Promise<UpstreamTool[] | null> }>()
  /** What runs with each login, or with a connector that needs none, so ending it ends them. */
  const running = new Map<string, Set<AbortController>>()
  /** Logins on their way in, which ending the connector or the person stops too. */
  const arriving = new Set<{ connectorId: string; owner: CredentialOwner; controller: AbortController }>()
  const revoking = new Set<Promise<void>>()
  let closing = false

  function notConnected(name: string): VaultError {
    return new VaultError("NOT_CONNECTED", `${name} is not connected.`)
  }

  function shuttingDown(): VaultError {
    return new VaultError("UPSTREAM", "Connections are shutting down.")
  }

  function expired(name: string, problem: string | null): VaultError {
    return new VaultError("EXPIRED", problem ?? `${name} needs to be connected again.`)
  }

  // ── Refreshing ───────────────────────────────────────────────────

  async function expire(id: string, name: string, problem: string): Promise<VaultError> {
    const ended = await store.changeCredential(id, { state: "expired", problem })
    return ended ? expired(name, problem) : notConnected(name)
  }

  function refreshedGrant(grant: Grant, answer: TokenAnswer): Grant {
    return {
      ...grant,
      accessToken: answer.accessToken,
      refreshToken: answer.refreshToken ?? grant.refreshToken,
      expiresAt: answer.expiresAt,
      scopes: answer.scopes ?? grant.scopes,
    }
  }

  async function refreshNow(credential: Credential, grant: Grant, name: string): Promise<void> {
    const { id } = credential
    const client = oauthClient(store, grant)
    if (!client) throw await expire(id, name, `The sign-in app of ${name} changed. Connect again.`)
    // A login made through a sign-in service, which is always Google's or Slack's, is renewed there, wherever the setting points now: the service holds its secret.
    const through = grant.client.type === "service" && grant.provider !== null ? { url: grant.client.url, provider: grant.provider } : null
    let answer: TokenAnswer
    try {
      answer = through === null
        ? await oauth.refresh(name, grant, client, credential.urls)
        : await service.refresh(name, through.url, through.provider, grant.refreshToken ?? "")
    } catch (error) {
      if (error instanceof RequestError) throw requestProblem(through === null ? `The sign-in of ${name}` : serviceName(through.url), error)
      if (!(error instanceof OAuthError)) throw error
      if (error.ended) throw await expire(id, name, `${name} ended this sign-in. Connect again.`)
      if (!error.clientRefused) throw new VaultError("UPSTREAM", `${name} could not renew the sign-in${error.note}. Try again in a moment.`)
      if (through !== null) throw serviceRefused(through.url, through.provider)
      if (grant.client.type === "app") {
        throw new VaultError("UPSTREAM", `${name} did not accept the sign-in app's client ID or secret. An admin needs to check them.`)
      }
      // Nothing but a new sign-in gets a new client, and this registration is of no use to one.
      await store.dropRegistration(grant.client.clientId)
      throw await expire(id, name, `${name} no longer knows Cogpit. Connect again.`)
    }
    const login = refreshedGrant(grant, answer)
    const kept = await store.changeCredential(id, { login })
    // Disconnected meanwhile: what just arrived was never asked to be ended.
    if (!kept) revoke({ ...credential, login })
  }

  /** One refresh at a time per login: a rotated refresh token works once. */
  function refresh(credential: Credential, grant: Grant, name: string): Promise<void> {
    const { id } = credential
    let pending = refreshing.get(id)
    if (!pending) {
      if (closing) return Promise.reject(shuttingDown())
      pending = refreshNow(credential, grant, name).finally(() => refreshing.delete(id))
      refreshing.set(id, pending)
    }
    return pending
  }

  // ── A stored login at work ───────────────────────────────────────

  /** The credential a call may use at this address, or why there is none. */
  function usable(connector: VaultConnector, owner: CredentialOwner, url: URL): Credential | null {
    const credential = store.credential(connector.id, owner)
    if (connector.auth.type === "none" && credential?.login.type !== "none") return null
    if (!credential) throw notConnected(connector.name)
    if (credential.state === "expired") throw expired(connector.name, credential.problem)
    if (credential.login.type !== connector.auth.type) throw expired(connector.name, `${connector.name} signs in another way now. Connect again.`)
    // The login goes nowhere it was not given for.
    if (!credential.urls.includes(url.href)) throw expired(connector.name, `The address of ${connector.name} changed. Connect again.`)
    return credential
  }

  function storedLogin(id: string, name: string): Login {
    function read(): Credential {
      const credential = store.credentialById(id)
      if (!credential) throw notConnected(name)
      if (credential.state === "expired") throw expired(name, credential.problem)
      return credential
    }

    return {
      async current() {
        const credential = read()
        const { login } = credential
        if (login.type !== "oauth" || login.refreshToken === null || login.expiresAt === null) return loginHeader(login)
        if (login.expiresAt - REFRESH_AHEAD_MS > now()) return loginHeader(login)
        try {
          await refresh(credential, login, name)
        } catch (error) {
          // It may still work for the last minute; the service decides.
          const transient = error instanceof VaultError && error.code === "UPSTREAM"
          if (!transient || login.expiresAt <= now()) throw error
        }
        return loginHeader(read().login)
      },
      async renew(refused) {
        const credential = read()
        const { login } = credential
        const header = loginHeader(login)
        // Someone else's call already renewed it.
        if (header?.value !== refused?.value) return header
        if (login.type !== "oauth" || login.refreshToken === null) return null
        await refresh(credential, login, name)
        return loginHeader(read().login)
      },
      async end() {
        const credential = store.credentialById(id)
        if (!credential) return notConnected(name)
        const problem = credential.login.type === "key"
          ? `${name} no longer accepts this key. Enter it again.`
          : `${name} no longer accepts this sign-in. Connect again.`
        return expire(id, name, problem)
      },
    }
  }

  function target(connector: VaultConnector, service: string, holder: string, login: Login): UpstreamTarget {
    return { name: connector.name, adapter: connector.adapter, url: serviceUrl(connector, service), stateless: connector.provider === "google", holder, login }
  }

  function anonymousTarget(connector: VaultConnector, service: string): UpstreamTarget {
    return target(connector, service, anonymousHolder(connector.id), fixedLogin(null, () => (
      new VaultError("UPSTREAM", `${connector.name} asks for a sign-in it was set up without. An admin needs to change that.`)
    )))
  }

  function anonymousHolder(connectorId: string): string {
    return `connector:${connectorId}`
  }

  /** Whose login a call goes out with. */
  function callTarget(connector: VaultConnector, service: string, owner: CredentialOwner): UpstreamTarget {
    const credential = usable(connector, owner, serviceUrl(connector, service))
    return credential
      ? target(connector, service, credential.id, storedLogin(credential.id, connector.name))
      : anonymousTarget(connector, service)
  }

  /** Run `work` until the login it uses ends. */
  async function whileHeld<T>(holder: string, signal: AbortSignal | null, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    if (closing) throw shuttingDown()
    const controller = new AbortController()
    const own = running.get(holder) ?? new Set()
    running.set(holder, own.add(controller))
    try {
      return await work(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal)
    } finally {
      own.delete(controller)
      if (own.size === 0) running.delete(holder)
    }
  }

  function stopHeld(holder: string, reason: VaultError): void {
    for (const controller of running.get(holder) ?? []) controller.abort(reason)
    upstream.drop(holder)
  }

  /** Whose login asks a service for its tools: nobody's, where there is none to send. */
  function askedBy(connector: VaultConnector, owner: CredentialOwner | null): CredentialOwner | null {
    return connector.auth.type === "none" ? null : owner
  }

  // ── Ending logins ────────────────────────────────────────────────

  /** Some providers end every token of an account at once: not while another login here is of the same account. */
  function sharesGrant({ client, issuer }: Grant, { owner, account }: Credential): boolean {
    return store.credentials().some((other) => (
      other.login.type === "oauth"
      && other.login.issuer === issuer
      && other.login.client.clientId === client.clientId
      && (sameOwner(other.owner, owner) || (account !== null && other.account === account))
    ))
  }

  /**
   * Best effort, after the login is gone from here. Never for one made through a
   * sign-in service: every Cogpit that uses it shares its Google app, and Google
   * would end the person's grant everywhere, other computers' logins with it.
   */
  function revoke(credential: Credential): void {
    const { login } = credential
    if (login.type !== "oauth" || login.client.type === "service" || sharesGrant(login, credential)) return
    const client = oauthClient(store, login)
    if (!client) return
    const done = oauth.revoke(login, client, credential.urls).finally(() => revoking.delete(done))
    revoking.add(done)
  }

  async function end(matches: (login: { connectorId: string; owner: CredentialOwner }) => boolean): Promise<void> {
    signIns.cancel(matches)
    const reason = new VaultError("NOT_CONNECTED", "This account was disconnected.")
    for (const arrival of [...arriving]) if (matches(arrival)) arrival.controller.abort(reason)
    toolLists.forgetOwn(matches)
    const ended = store.credentials().filter(matches)
    if (ended.length === 0) return
    const written = store.removeCredentials(ended.map(({ id }) => id))
    for (const credential of ended) {
      stopHeld(credential.id, reason)
      revoke(credential)
    }
    await written
  }

  // ── Taking a login in ────────────────────────────────────────────

  /**
   * Try a login before it is kept. Throws when a service does not accept it;
   * resolves what they listed, by address, and why a service that took the
   * login still would not serve it.
   */
  async function tryLogin(
    connector: VaultConnector,
    holder: string,
    login: (service: string) => Login,
    { strict, signal, refusedAlready }: { strict: boolean; signal: AbortSignal; refusedAlready: () => VaultError | null },
  ): Promise<{ listed: [string, UpstreamTool[]][]; problem: string | null }> {
    const tried = await Promise.allSettled(connector.services.map(async ({ slug }): Promise<[string, UpstreamTool[]]> => {
      const asked = target(connector, slug, holder, login(slug))
      return [asked.url.href, await upstream.listTools(asked, signal)]
    }))
    const failures = tried.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []))
    signal.throwIfAborted()
    // A service that refused the login refused it, even when the list's own time ran out while it said why.
    const refused = failures.find((error) => error instanceof VaultError && error.code === "BAD_SIGN_IN") ?? (failures.length > 0 ? refusedAlready() : null)
    // A sign-in cannot be taken back once its code is spent, so a service merely out of reach does not undo it.
    if (refused || (strict && failures.length > 0)) throw refused ?? failures[0]
    return {
      listed: tried.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : [])),
      problem: failures.map(lastingProblem).find((problem) => problem !== null) ?? null,
    }
  }

  /** Why a service that answered will not work with a login, in its own words; null for one merely out of reach. */
  function lastingProblem(error: unknown): string | null {
    return error instanceof VaultError && error.code === "UPSTREAM" && error.detail !== null ? forPerson(error) : null
  }

  /** Puts on a kept login why its service will not work with it, or takes that off once it does. */
  async function noteProblem(id: string, problem: string | null): Promise<void> {
    const credential = store.credentialById(id)
    if (credential?.state !== "connected" || credential.problem === problem) return
    await store.changeCredential(id, { problem }).catch((error: unknown) => {
      console.error("[connections] A login's problem could not be saved:", error)
    })
  }

  async function identify(connector: VaultConnector, holder: string, login: (service: string) => Login, signal: AbortSignal): Promise<string | null> {
    if (!connector.identify) return null
    const { service, tool, args } = connector.identify
    try {
      const result = await upstream.callTool(target(connector, service, holder, login(service)), { name: tool, arguments: args }, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(IDENTIFY_MS)]),
      })
      return identifiedAccount(result)
    } catch (error) {
      if (connector.adapter === "figma" || signal.aborted || (error instanceof VaultError && error.code === "BAD_SIGN_IN")) throw error
      return null
    }
  }

  /** Run `work`, which brings a login in, until what it connects is removed or disconnected. */
  async function whileArriving<T>(login: { connectorId: string; owner: CredentialOwner }, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const arrival = { connectorId: login.connectorId, owner: login.owner, controller }
    arriving.add(arrival)
    try {
      return await work(controller.signal)
    } catch (error) {
      throw controller.signal.aborted ? controller.signal.reason : error
    } finally {
      arriving.delete(arrival)
    }
  }

  function notWanted(): VaultError {
    return new VaultError("BAD_SIGN_IN", "This sign-in was cancelled, or the account may no longer use the connection. Nothing was connected.")
  }

  /** Every secret behind a login, its app's included, which no word of a service's may carry back to a person. */
  function loginSecrets(login: Credential["login"]): string[] {
    if (login.type === "key") return [login.key]
    if (login.type !== "oauth") return []
    return [login.accessToken, login.refreshToken, oauthClient(store, login)?.clientSecret ?? null].filter((secret): secret is string => secret !== null)
  }

  /**
   * Why a login is not kept: the service that refused it, by the name people know
   * it by, its own reason when it gave one, and what to do. Google's are told
   * apart even alone, as Gmail or Drive.
   */
  function refusal(connector: VaultConnector, slug: string, login: Credential["login"], refused: ServiceRefusal | null): VaultError {
    const google = connector.provider === "google"
    const name = connector.services.length > 1 || google
      ? connector.services.find((service) => service.slug === slug)?.label ?? connector.name
      : connector.name
    // Google lets people untick what they allow, and a service then refuses the whole sign-in. A work account's
    // admin can also keep a service to apps they trust, which no checkbox changes.
    const retry = google
      ? "If Google showed checkboxes, tick all of them, then connect again. On a work account, its Google Workspace admin may first need to trust this app."
      : "Connect again."
    const sentence = {
      oauth: `${name} did not accept this sign-in. ${retry}`,
      key: `${name} did not accept this key.`,
      none: `${name} asks for a sign-in it was set up without.`,
    }[login.type]
    return new VaultError("BAD_SIGN_IN", sentence, { detail: refused && refusalDetail(google ? "Google" : name, refused) })
  }

  /** Try it, name its account, keep it unless it is not wanted any more. */
  async function takeIn(
    connector: VaultConnector,
    credential: Credential,
    { strict, signal, mayCommit, alsoSecret = null }: { strict: boolean; signal: AbortSignal; mayCommit: () => boolean; alsoSecret?: string | null },
  ): Promise<StoredConnection> {
    const header = loginHeader(credential.login)
    const secrets = [...loginSecrets(credential.login), ...(alsoSecret === null ? [] : [alsoSecret])]
    // Kept for the trial: a refusal whose reason a deadline cut short is still one.
    let refused: VaultError | null = null
    let refusedBy: string | null = null
    const login = (slug: string) => fixedLogin(header, (said) => (refused ??= refusal(connector, slug, credential.login, said)), {
      refusalSecrets: secrets,
      refusing: () => void (refusedBy ??= slug),
    })
    const refusedAlready = () => refused ?? (refusedBy === null ? null : refusal(connector, refusedBy, credential.login, null))
    try {
      const { listed, problem } = await tryLogin(connector, credential.id, login, { strict, signal, refusedAlready })
      const account = credential.account ?? await identify(connector, credential.id, login, signal)
      const named = { ...credential, account, problem }
      const earlier = await store.saveCredential(named, () => {
        signal.throwIfAborted()
        // Refused while being named, its reason cut short by a deadline: still not kept.
        const refusedNow = refusedAlready()
        if (refusedNow) throw refusedNow
        if (!mayCommit()) throw notWanted()
      })
      for (const [url, tools] of listed) toolLists.set(connector, url, askedBy(connector, credential.owner), tools)
      if (earlier) stopHeld(earlier.id, new VaultError("UPSTREAM", `${connector.name} was connected again. Try once more.`))
      return storedConnection(named)
    } catch (error) {
      upstream.drop(credential.id)
      revoke(credential)
      throw error
    }
  }

  // ── Tools ────────────────────────────────────────────────────────

  function freshKey({ holder, url }: UpstreamTarget): string {
    return JSON.stringify([holder, url.href])
  }

  function freshList(connector: VaultConnector, asked: UpstreamTarget, owner: CredentialOwner | null): Promise<UpstreamTool[] | null> {
    for (const [key, { until }] of freshTools) if (until <= now()) freshTools.delete(key)
    const key = freshKey(asked)
    const known = freshTools.get(key)
    if (known) return known.tools
    const listed = whileHeld(asked.holder, null, (signal) => upstream.listTools(asked, signal)).then(async (tools) => {
      await noteProblem(asked.holder, null)
      // Nothing for a stranger says nothing about what there is for someone signed in.
      if (tools.length === 0 && owner === null && connector.auth.type !== "none") return null
      toolLists.set(connector, asked.url.href, owner, tools)
      return tools
    }, async (error: unknown) => {
      const problem = lastingProblem(error)
      if (problem !== null) await noteProblem(asked.holder, problem)
      throw error
    })
    freshTools.set(key, { until: now() + TOOLS_FRESH_MS, tools: listed })
    listed.catch(() => freshTools.delete(key))
    return listed
  }

  /** What a service lists to anyone. One that wants a sign-in is not asked again for a while. */
  async function anonymousList(connector: VaultConnector, asked: UpstreamTarget): Promise<UpstreamTool[] | null> {
    try {
      return await freshList(connector, asked, null)
    } catch {
      freshTools.set(freshKey(asked), { until: now() + TOOLS_FRESH_MS, tools: Promise.resolve(null) })
      return null
    }
  }

  async function tools(connector: VaultConnector, service: string, owner: CredentialOwner | null): Promise<UpstreamTool[] | null> {
    const anonymous = anonymousTarget(connector, service)
    let failure: unknown = null
    if (owner || connector.auth.type === "none") {
      try {
        return await freshList(connector, owner ? callTarget(connector, service, owner) : anonymous, askedBy(connector, owner))
      } catch (error) {
        const signedOut = error instanceof VaultError && (error.code === "NOT_CONNECTED" || error.code === "EXPIRED")
        if (!signedOut) failure = error
      }
    }
    const seen = toolLists.get(connector, anonymous.url.href, owner)
    if (seen) return seen
    if (failure) throw failure
    return anonymousList(connector, anonymous)
  }

  return {
    async open() {
      await store.open()
      await toolLists.open()
    },

    async close() {
      closing = true
      const reason = shuttingDown()
      for (const { controller } of arriving) controller.abort(reason)
      for (const held of running.values()) for (const controller of held) controller.abort(reason)
      const goodbyes = Promise.allSettled([upstream.close(), ...revoking])
      let late: ReturnType<typeof setTimeout> | undefined
      const overdue = new Promise<void>((resolve) => {
        late = setTimeout(resolve, GOODBYE_MS)
      })
      // A refresh on its way may have used up the old token: its answer is waited for and written, as long as the
      // request may take. Nothing else is worth that long.
      await Promise.all([Promise.allSettled(refreshing.values()), Promise.race([goodbyes, overdue])])
      clearTimeout(late)
      await Promise.all([store.close(), toolLists.close()])
    },

    connections: async () => store.credentials().map(storedConnection),

    beginSignIn: (request) => signIns.begin(request),
    pendingSignIn: async (state) => signIns.pending(state),
    cancelSignIn: async (state) => signIns.forget(state),

    async finishSignIn(params, mayCommit) {
      const asked = signIns.pending(params.state)
      if (!asked) throw spentState()
      return whileArriving(asked, async (signal) => {
        const { connector, credential, exchangedWith } = await signIns.finish(params)
        return takeIn(connector, credential, { strict: false, signal, mayCommit, alsoSecret: exchangedWith })
      })
    },

    async claimSignIn(state, proof, mayCommit) {
      const asked = signIns.pending(state)
      if (!asked) throw spentState()
      return whileArriving(asked, async (signal) => {
        const claimed = await signIns.claim(state, proof)
        if (claimed.status !== "signed-in") return claimed
        return { status: "connected", connection: await takeIn(claimed.connector, claimed.credential, { strict: false, signal, mayCommit }) }
      })
    },

    async saveKey(connector, owner, rawKey, mayCommit) {
      const { auth } = connector
      const key = rawKey.trim()
      if (connector.services.length === 0) throw new VaultError("BAD_REQUEST", `${connector.name} has no address.`)
      const urls = connector.services.map(({ slug }) => serviceUrl(connector, slug).href)
      let login: Credential["login"]
      if (auth.type === "none") {
        login = { type: "none" }
      } else if (auth.type === "key") {
        if (!HEADER_NAME.test(auth.header) || RESERVED_HEADERS.test(auth.header) || !/^[\x20-\x7e]{0,64}$/.test(auth.prefix)) {
          throw new VaultError("BAD_REQUEST", `The key of ${connector.name} is set up for a header Cogpit cannot send.`)
        }
        if (!isSecret(key)) throw new VaultError("BAD_REQUEST", "A key is at least six letters, digits or symbols on one line, without spaces.")
        login = { type: "key", header: auth.header.toLowerCase(), prefix: auth.prefix, key }
      } else {
        throw new VaultError("BAD_REQUEST", `${connector.name} does not use a key.`)
      }
      const credential: Credential = {
        id: randomUUID(),
        connectorId: connector.id,
        owner,
        account: null,
        connectedAt: now(),
        state: "connected",
        problem: null,
        urls,
        login,
      }
      return whileArriving(credential, (signal) => takeIn(connector, credential, { strict: true, signal, mayCommit }))
    },

    disconnect: (connectorId, owner) => end((login) => login.connectorId === connectorId && sameOwner(login.owner, owner)),

    async forget(gone) {
      if ("userId" in gone) return end(({ owner }) => owner.type === "user" && owner.userId === gone.userId)
      toolLists.forget(gone.connectorId)
      stopHeld(anonymousHolder(gone.connectorId), new VaultError("NOT_CONNECTED", "This connection was removed."))
      return end(({ connectorId }) => connectorId === gone.connectorId)
    },

    apps: async () => store.apps().map(signInApp),
    async saveApp({ clientId: rawClientId, clientSecret: rawSecret, ...app }) {
      const clientId = rawClientId.trim()
      const clientSecret = rawSecret?.trim()
      if (!app.id || !isHeaderSafe(clientId) || (clientSecret && !isHeaderSafe(clientSecret))) {
        throw new VaultError("BAD_REQUEST", "A sign-in app needs a client ID and secret without spaces.")
      }
      return signInApp(await store.saveApp({ ...app, clientId, ...(clientSecret !== undefined && { clientSecret }) }))
    },
    removeApp: (id) => store.removeApp(id),

    tools,

    async call(connector, service, owner, tool, options) {
      const asked = callTarget(connector, service, owner)
      return whileHeld(asked.holder, options.signal, (signal) => upstream.callTool(asked, tool, { ...options, signal }))
    },
  }
}
