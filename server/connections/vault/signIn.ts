import { randomBytes, randomUUID } from "node:crypto"
import type { AuthServer } from "./authServer"
import { safeUrl, RequestError, requestProblem } from "./http"
import { accountLabel, emailClaim, idTokenClaims } from "./identity"
import {
  chooseAuthMethod,
  errorCodeNote,
  OAuthError,
  pkcePair,
  type OAuth,
  type OAuthClient,
  type RegisterRequest,
  type TokenAnswer,
} from "./oauth"
import { sameOwner } from "./owners"
import { borrowsProvider, googleScopeProblem, providerLabel, serviceUrl, slackTeam, slackTokens, type Provider } from "./providers"
import type { AppRecord, AuthMethod, Credential, Grant, GrantClient, Registration, SecretStore } from "./secrets"
import { serviceBegin, serviceCallback, serviceRefused, type ServiceClaim, type SignInService } from "./signInService"
import {
  VaultError,
  type CallbackParams,
  type CredentialOwner,
  type PendingSignIn,
  type SignInRequest,
  type SignInTicket,
  type ClaimOutcome,
  type VaultConnector,
} from "./types"

/** A person's way through a provider's sign-in page: the ticket out, and what comes back. */

const SIGN_IN_MS = 10 * 60_000
const MAX_PENDING = 500
const MAX_PENDING_PER_OWNER = 10
/** A younger registration is not why an earlier try never came back. */
const FRESH_REGISTRATION_MS = 60 * 60_000
const MAX_CODE_LENGTH = 8_192
const IDENTITY_SCOPES = ["openid", "email"]
const GOOGLE_TOKEN_ISSUERS = ["https://accounts.google.com", "accounts.google.com"]

interface Attempt {
  connector: VaultConnector
  /** The services' addresses as they were when the person set out. */
  urls: string[]
  owner: CredentialOwner
  redirectUri: string
  expiresAt: number
  verifier: string
  server: AuthServer
  client: GrantClient
  authMethod: AuthMethod
  resources: string[]
  scopes: string[]
}

/** The client a login was made with; null when its app is gone, is another client now, or is for another sign-in. */
export function oauthClient(store: SecretStore, { client, authMethod, issuer }: Pick<Grant, "client" | "authMethod" | "issuer">): OAuthClient | null {
  if (client.type === "registered") return { clientId: client.clientId, clientSecret: client.clientSecret, authMethod }
  // The service keeps its secret, and renews the login itself.
  if (client.type === "service") return { clientId: client.clientId, clientSecret: null, authMethod: "none" }
  const app = store.app(client.appId)
  if (!app || app.clientId !== client.clientId || app.issuer !== issuer) return null
  return { clientId: app.clientId, clientSecret: app.clientSecret, authMethod }
}

export function spentState(): VaultError {
  return new VaultError("BAD_SIGN_IN", "This sign-in was already used or took too long. Start it again.")
}

/** A sign-in through a sign-in service that is not over. */
export type Waiting = Exclude<ClaimOutcome, { status: "connected" }>

export interface SignIns {
  begin(request: SignInRequest): Promise<SignInTicket>
  pending(state: string): PendingSignIn | null
  /** The login the callback brought, not saved yet. Its account is null when the service has still to be asked. */
  finish(params: CallbackParams): Promise<{ connector: VaultConnector; credential: Credential; exchangedWith: string | null }>
  /** As finish, for a sign-in through a sign-in service, with `proof` that its person is here; or how it stands while it is not over. */
  claim(state: string, proof: string): Promise<{ status: "signed-in"; connector: VaultConnector; credential: Credential } | Waiting>
  /** What a pending sign-in would connect to is not wanted any more. */
  cancel(matches: (attempt: Pick<PendingSignIn, "connectorId" | "owner">) => boolean): void
  /** The sign-in `state` is not wanted any more. */
  forget(state: string): void
}

export function createSignIns({ oauth, service, store, now }: { oauth: OAuth; service: SignInService; store: SecretStore; now: () => number }): SignIns {
  const attempts = new Map<string, Attempt>()
  const registering = new Map<string, Promise<Registration>>()

  function dropExpired(): void {
    for (const [state, { expiresAt }] of attempts) if (expiresAt <= now()) attempts.delete(state)
  }

  function makeRoom(owner: CredentialOwner): void {
    dropExpired()
    // Oldest first, as they were added.
    const own = [...attempts].filter(([, attempt]) => sameOwner(attempt.owner, owner))
    for (const [state] of own.slice(0, Math.max(0, own.length - MAX_PENDING_PER_OWNER + 1))) attempts.delete(state)
    if (attempts.size >= MAX_PENDING) throw new VaultError("BAD_REQUEST", "Too many sign-ins are under way. Try again in a few minutes.")
  }

  function appFor(connector: VaultConnector, appId: string | null): AppRecord | null {
    if (appId === null) {
      if (connector.provider === null) return null
      throw new VaultError("NO_APP", `An admin needs to add a sign-in app for ${connector.name}.`)
    }
    const app = store.app(appId)
    if (!app) throw new VaultError("NO_APP", `The sign-in app for ${connector.name} is missing. An admin needs to add it.`)
    // A Google client only ever signs in to Google's services, whatever a service says about itself.
    if (app.provider !== connector.provider) throw new VaultError("BAD_REQUEST", `The sign-in app for ${connector.name} is for another provider.`)
    return app
  }

  /** The one sign-in of every service of a connector, and what its token is to be good for. */
  async function signInFor(connector: VaultConnector, urls: readonly URL[]): Promise<{ server: AuthServer; resources: string[]; scopes: string[] }> {
    if (connector.provider !== null) {
      return { server: await oauth.providerServer(connector.provider), resources: [], scopes: [] }
    }
    const found = await Promise.all(urls.map((url) => oauth.discover(connector.name, url)))
    const { server } = found[0]
    if (borrowsProvider(server)) {
      throw new VaultError("BAD_REQUEST", `${connector.name} signs in with Google or Slack. Set it up with that sign-in app.`)
    }
    if (found.some((other) => other.server.issuer !== server.issuer)) {
      throw new VaultError("BAD_REQUEST", `The services of ${connector.name} do not share one sign-in.`)
    }
    return {
      server,
      resources: [...new Set(found.flatMap(({ resource }) => resource ?? []))],
      scopes: [...new Set(found.flatMap(({ scopes }) => scopes))],
    }
  }

  function requestedScopes(connector: VaultConnector, configured: readonly string[], server: AuthServer, offered: readonly string[]): string[] {
    if (connector.provider === "google") return [...new Set([...configured, ...IDENTITY_SCOPES])]
    if (connector.provider === "slack") return [...configured]
    const wanted = configured.length > 0 ? configured : offered
    return [...new Set([...wanted, ...server.scopes.filter((scope) => scope === "offline_access")])]
  }

  /** Cogpit as this service knows it, registered when it does not. */
  async function registrationFor(
    connector: VaultConnector,
    owner: CredentialOwner,
    request: RegisterRequest,
  ): Promise<Registration> {
    const { server, redirectUri } = request
    const known = store.registration(server.issuer, redirectUri)
    // A service that forgot Cogpit fails on its own page, which never says so here: a second try registers again.
    const abandoned = known !== null && known.createdAt < now() - FRESH_REGISTRATION_MS
      && [...attempts.values()].some((attempt) => (
        attempt.connector.id === connector.id && sameOwner(attempt.owner, owner) && attempt.client.clientId === known.clientId
      ))
    if (known && !abandoned && (known.expiresAt === null || known.expiresAt > now())) return known

    const key = JSON.stringify([server.issuer, redirectUri])
    let pending = registering.get(key)
    if (!pending) {
      pending = oauth.register(connector.name, request)
        .then(async (registration) => {
          await store.saveRegistration(registration)
          return registration
        })
        .finally(() => registering.delete(key))
      registering.set(key, pending)
    }
    return pending
  }

  /** The client to sign in as: the admin's app, or Cogpit as the service registers it. */
  async function clientFor(
    connector: VaultConnector,
    owner: CredentialOwner,
    app: AppRecord | null,
    request: RegisterRequest,
  ): Promise<Pick<Attempt, "client" | "authMethod">> {
    if (app) {
      return { client: { type: "app", appId: app.id, clientId: app.clientId }, authMethod: chooseAuthMethod(request.server, app.clientSecret) }
    }
    const { clientId, clientSecret, authMethod } = await registrationFor(connector, owner, request)
    return { client: { type: "registered", clientId, clientSecret }, authMethod }
  }

  function authorizationUrl(attempt: Attempt, state: string, challenge: string): string {
    const { connector, server, scopes } = attempt
    const url = new URL(server.authorizationEndpoint)
    const parameters: Record<string, string> = {
      response_type: "code",
      client_id: attempt.client.clientId,
      redirect_uri: attempt.redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(scopes.length > 0 && { scope: scopes.join(" ") }),
      // Without consent asked for, a second sign-in gets no refresh token.
      ...(scopes.includes("offline_access") && { prompt: "consent" }),
      ...(connector.provider === "google" && { access_type: "offline", prompt: "consent", include_granted_scopes: "false" }),
    }
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value)
    for (const resource of attempt.resources) url.searchParams.append("resource", resource)
    return url.href
  }

  /** A sign-in through the sign-in service at `url`, as its app at `provider`. */
  async function serviceClient(url: string, provider: Provider): Promise<Pick<Attempt, "client" | "authMethod" | "redirectUri">> {
    return { client: { type: "service", url, clientId: await service.clientId(url, provider) }, authMethod: "none", redirectUri: serviceCallback(url, provider) }
  }

  /** The provider a sign-in through a sign-in service is with: only Google or Slack, and only without an app of its own, as the service's apps are for them and nothing else. */
  function serviceProvider(connector: VaultConnector): Provider {
    if (connector.provider === null || connector.auth.type !== "oauth" || connector.auth.appId !== null) {
      throw new VaultError("BAD_REQUEST", `${connector.name} does not sign in through a sign-in service.`)
    }
    return connector.provider
  }

  async function begin({ connector, owner, returnTo: asked }: SignInRequest): Promise<SignInTicket> {
    const { auth } = connector
    if (auth.type !== "oauth" || connector.services.length === 0) {
      throw new VaultError("BAD_REQUEST", `${connector.name} has no sign-in.`)
    }
    const returnTo = asked.type === "service" ? { ...asked, provider: serviceProvider(connector) } : asked
    if (returnTo.type === "callback" && !safeUrl(returnTo.redirectUri)) {
      throw new VaultError("BAD_REQUEST", "Signing in needs Cogpit to have an https address.")
    }
    const addresses = connector.services.map(({ slug }) => serviceUrl(connector, slug))
    const urls = addresses.map(({ href }) => href)
    const app = returnTo.type === "callback" ? appFor(connector, auth.appId) : null
    const { server, resources, scopes: offered } = await signInFor(connector, addresses)
    if (app && app.issuer !== null && app.issuer !== server.issuer) throw otherSignIn(connector.name)
    const scopes = requestedScopes(connector, auth.scopes, server, offered)
    const way = returnTo.type === "service"
      ? await serviceClient(returnTo.url, returnTo.provider)
      : { ...await clientFor(connector, owner, app, { server, redirectUri: returnTo.redirectUri, scopes, configured: urls }), redirectUri: returnTo.redirectUri }
    makeRoom(owner)

    const { verifier, challenge } = pkcePair()
    const attempt: Attempt = {
      connector: structuredClone(connector),
      urls,
      owner,
      expiresAt: now() + SIGN_IN_MS,
      verifier,
      server,
      ...way,
      resources,
      scopes,
    }
    const state = randomBytes(32).toString("base64url")
    // Held before anything is awaited, so sign-ins started together count against the limits together.
    attempts.set(state, attempt)
    if (returnTo.type === "callback") return { url: authorizationUrl(attempt, state, challenge), state, expiresAt: attempt.expiresAt }
    try {
      await service.start(returnTo.url, returnTo.provider, { id: state, challenge, scopes, returnTo: returnTo.back })
    } catch (error) {
      if (attempts.get(state) === attempt) attempts.delete(state)
      throw error
    }
    // Newer sign-ins of the same person may have pushed it out meanwhile.
    if (attempts.get(state) !== attempt) throw new VaultError("BAD_REQUEST", "Too many sign-ins are under way. Try again in a few minutes.")
    return { url: serviceBegin(returnTo.url, returnTo.provider, state), state, expiresAt: attempt.expiresAt }
  }

  function otherSignIn(name: string): VaultError {
    return new VaultError("UPSTREAM", `${name} signs in somewhere its sign-in app is not for. An admin needs to check it.`)
  }

  /** The code for tokens, and the app secret it was sent with. Every failure is the person's to start over from. */
  async function exchange(attempt: Attempt, code: string): Promise<{ answer: TokenAnswer; secret: string | null }> {
    const { connector: { name, provider }, client: grantClient, server: { issuer } } = attempt
    // Before its secret is sent for the first time: whichever sign-in gets here first is the only one an app's goes to.
    if (grantClient.type === "app") {
      await store.bindApp(grantClient.appId, grantClient.clientId, issuer).catch((error: unknown) => {
        throw new VaultError("BAD_SIGN_IN", "Cogpit could not save this sign-in. Start it again.", { cause: error })
      })
    }
    const client = oauthClient(store, { client: grantClient, authMethod: attempt.authMethod, issuer })
    if (!client) {
      const app = grantClient.type === "app" ? store.app(grantClient.appId) : null
      if (app?.clientId === grantClient.clientId) throw otherSignIn(name)
      throw new VaultError("NO_APP", `The sign-in app for ${name} was changed or removed while you were signing in.`)
    }
    try {
      return { answer: await oauth.exchange(name, { ...attempt, provider, client, code, configured: attempt.urls }), secret: client.clientSecret }
    } catch (error) {
      if (error instanceof RequestError) throw requestProblem(`The sign-in of ${name}`, error)
      if (!(error instanceof OAuthError)) throw error
      if (!error.clientRefused) throw codeRefused(name, error)
      if (grantClient.type === "app") {
        throw new VaultError("BAD_SIGN_IN", `${name} did not accept the sign-in app's client ID or secret. An admin needs to check them.`)
      }
      await store.dropRegistration(grantClient.clientId)
      throw new VaultError("BAD_SIGN_IN", `${name} did not recognize Cogpit. Start the sign-in again.`)
    }
  }

  function codeRefused(name: string, error: OAuthError): VaultError {
    return new VaultError("BAD_SIGN_IN", `${name} refused the sign-in${error.note}. Start it again.`)
  }

  /** The provider's sign-in page sent the person back with `error`. */
  function pageRefused(name: string, error: string): VaultError {
    if (error === "access_denied") return new VaultError("BAD_SIGN_IN", `The sign-in to ${name} was cancelled.`)
    return new VaultError("BAD_SIGN_IN", `${name} refused the sign-in${errorCodeNote(error)}. Start it again.`)
  }

  function checkGoogle(attempt: Attempt, answer: TokenAnswer, granted: readonly string[]): string | null {
    const problem = googleScopeProblem(attempt.scopes, granted)
    if (problem) throw new VaultError("BAD_SIGN_IN", problem)
    if (answer.refreshToken === null) {
      throw new VaultError("BAD_SIGN_IN", "Google did not give Cogpit lasting access. Connect again and allow everything it asks for.")
    }
    const claims = idTokenClaims(answer.idToken, { clientId: attempt.client.clientId, issuers: GOOGLE_TOKEN_ISSUERS, now: now() })
    if (!claims) throw new VaultError("BAD_SIGN_IN", "Google did not say whose account this is. Connect again.")
    return emailClaim(claims)
  }

  function slackAccount({ body }: TokenAnswer): string | null {
    const person = slackTokens(body)
    const name = accountLabel(person.email) ?? accountLabel(person.name)
    const team = accountLabel(slackTeam(body))
    return name && team ? `${name} (${team})` : name ?? team
  }

  async function accountOf(attempt: Attempt, answer: TokenAnswer, granted: readonly string[]): Promise<string | null> {
    if (attempt.connector.provider === "google") return checkGoogle(attempt, answer, granted)
    if (attempt.connector.provider === "slack") return slackAccount(answer)
    const { server, client } = attempt
    const email = emailClaim(idTokenClaims(answer.idToken, { clientId: client.clientId, issuers: [server.issuer], now: now() }))
    if (email || server.userinfoEndpoint === null || !IDENTITY_SCOPES.some((scope) => granted.includes(scope))) return email
    const person = await oauth.userinfo(server.userinfoEndpoint, answer.accessToken, attempt.urls).catch(() => null)
    return emailClaim(person) ?? accountLabel(person?.preferred_username) ?? accountLabel(person?.name)
  }

  /** The attempt a state belongs to, spent by asking. One through a sign-in service is never answered here: only its claim finishes it. */
  function take(state: string): Attempt {
    dropExpired()
    const attempt = attempts.get(state)
    if (!attempt || attempt.client.type === "service") throw spentState()
    attempts.delete(state)
    return attempt
  }

  async function finish(params: CallbackParams): Promise<{ connector: VaultConnector; credential: Credential; exchangedWith: string | null }> {
    const attempt = take(params.state)
    const { connector, server } = attempt
    const fromServer = params.iss === undefined ? !server.namesIssuer : params.iss === server.issuer
    if (!fromServer) throw new VaultError("BAD_SIGN_IN", `This answer did not come from the sign-in of ${connector.name}. Start it again.`)
    if (params.error !== undefined) throw pageRefused(connector.name, params.error)
    if (!params.code || params.code.length > MAX_CODE_LENGTH) {
      throw new VaultError("BAD_SIGN_IN", `${connector.name} sent nothing to sign in with. Start it again.`)
    }
    const { answer, secret } = await exchange(attempt, params.code)
    // An admin may change the app's secret meanwhile: the one sent is what a service could repeat.
    return { ...await signedIn(attempt, answer), exchangedWith: secret }
  }

  async function claim(state: string, proof: string): Promise<{ status: "signed-in"; connector: VaultConnector; credential: Credential } | Waiting> {
    dropExpired()
    const attempt = attempts.get(state)
    const client = attempt?.client
    if (!attempt || client?.type !== "service") throw spentState()
    const { name } = attempt.connector
    const { url } = client
    const provider = serviceProvider(attempt.connector)
    let claimed: ServiceClaim
    try {
      claimed = await service.claim(name, url, provider, { id: state, verifier: attempt.verifier, proof })
    } catch (error) {
      // Out of reach for now, before the code was spent: asked again until the sign-in runs out.
      if (error instanceof RequestError) return { status: "pending" }
      attempts.delete(state)
      if (!(error instanceof OAuthError)) throw error
      throw error.clientRefused ? serviceRefused(url, provider) : codeRefused(name, error)
    }
    switch (claimed.status) {
      case "pending":
      case "answered":
      case "busy":
        return claimed
      case "wrong":
        if (claimed.left > 0) return { status: "wrong" }
        attempts.delete(state)
        throw new VaultError("BAD_SIGN_IN", "The code was wrong too many times, so the sign-in ended. Connect again.")
      case "gone":
        attempts.delete(state)
        throw spentState()
      case "refused":
        attempts.delete(state)
        throw pageRefused(name, claimed.error)
      case "failed":
        attempts.delete(state)
        throw new VaultError("BAD_SIGN_IN", `${providerLabel(provider)} could not finish the sign-in to ${name}. Connect again.`)
      case "signed-in":
        attempts.delete(state)
        return { status: "signed-in", ...await signedIn(attempt, claimed.answer) }
    }
  }

  /** The login a sign-in brought, once its account is known. */
  async function signedIn(attempt: Attempt, answer: TokenAnswer): Promise<{ connector: VaultConnector; credential: Credential }> {
    const { connector, server, client } = attempt
    const granted = answer.scopes ?? attempt.scopes
    const account = await accountOf(attempt, answer, granted)
    const login: Grant = {
      type: "oauth",
      accessToken: answer.accessToken,
      refreshToken: answer.refreshToken,
      expiresAt: answer.expiresAt,
      scopes: granted,
      client,
      provider: connector.provider,
      issuer: server.issuer,
      tokenEndpoint: server.tokenEndpoint,
      revocationEndpoint: server.revocationEndpoint,
      authMethod: attempt.authMethod,
      resources: attempt.resources,
    }
    return {
      connector,
      credential: {
        id: randomUUID(),
        connectorId: connector.id,
        owner: attempt.owner,
        account,
        connectedAt: now(),
        state: "connected",
        problem: null,
        urls: attempt.urls,
        login,
      },
    }
  }

  return {
    begin,
    pending(state) {
      const attempt = attempts.get(state)
      if (!attempt || attempt.expiresAt <= now()) return null
      return { connectorId: attempt.connector.id, owner: attempt.owner, expiresAt: attempt.expiresAt }
    },
    finish,
    claim,
    cancel(matches) {
      for (const [state, { connector, owner }] of attempts) {
        if (matches({ connectorId: connector.id, owner })) attempts.delete(state)
      }
    },
    forget(state) {
      attempts.delete(state)
    },
  }
}
