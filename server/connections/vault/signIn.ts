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
import { borrowsProvider, googleScopeProblem, serviceUrl, slackTeam, slackTokens } from "./providers"
import type { AppRecord, AuthMethod, Credential, Grant, GrantClient, Registration, SecretStore } from "./secrets"
import {
  VaultError,
  type CallbackParams,
  type CredentialOwner,
  type PendingSignIn,
  type SignInRequest,
  type SignInTicket,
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
  const app = store.app(client.appId)
  if (!app || app.clientId !== client.clientId || app.issuer !== issuer) return null
  return { clientId: app.clientId, clientSecret: app.clientSecret, authMethod }
}

export function spentState(): VaultError {
  return new VaultError("BAD_SIGN_IN", "This sign-in was already used or took too long. Start it again.")
}

export interface SignIns {
  begin(request: SignInRequest): Promise<SignInTicket>
  pending(state: string): PendingSignIn | null
  /** The login the callback brought, not saved yet. Its account is null when the service has still to be asked. */
  finish(params: CallbackParams): Promise<{ connector: VaultConnector; credential: Credential }>
  /** What a pending sign-in would connect to is not wanted any more. */
  cancel(matches: (attempt: Pick<PendingSignIn, "connectorId" | "owner">) => boolean): void
}

export function createSignIns({ oauth, store, now }: { oauth: OAuth; store: SecretStore; now: () => number }): SignIns {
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

  async function begin({ connector, owner, redirectUri }: SignInRequest): Promise<SignInTicket> {
    if (connector.auth.type !== "oauth" || connector.services.length === 0) {
      throw new VaultError("BAD_REQUEST", `${connector.name} has no sign-in.`)
    }
    if (!safeUrl(redirectUri)) throw new VaultError("BAD_REQUEST", "Signing in needs Cogpit to have an https address.")
    const addresses = connector.services.map(({ slug }) => serviceUrl(connector, slug))
    const urls = addresses.map(({ href }) => href)
    const app = appFor(connector, connector.auth.appId)
    const { server, resources, scopes: offered } = await signInFor(connector, addresses)
    if (app && app.issuer !== null && app.issuer !== server.issuer) throw otherSignIn(connector.name)
    const scopes = requestedScopes(connector, connector.auth.scopes, server, offered)
    const client = await clientFor(connector, owner, app, { server, redirectUri, scopes, configured: urls })
    makeRoom(owner)

    const { verifier, challenge } = pkcePair()
    const attempt: Attempt = {
      connector: structuredClone(connector),
      urls,
      owner,
      redirectUri,
      expiresAt: now() + SIGN_IN_MS,
      verifier,
      server,
      ...client,
      resources,
      scopes,
    }
    const state = randomBytes(32).toString("base64url")
    attempts.set(state, attempt)
    return { url: authorizationUrl(attempt, state, challenge), state, expiresAt: attempt.expiresAt }
  }

  function otherSignIn(name: string): VaultError {
    return new VaultError("UPSTREAM", `${name} signs in somewhere its sign-in app is not for. An admin needs to check it.`)
  }

  /** The code for tokens. Every failure is the person's to start over from. */
  async function exchange(attempt: Attempt, code: string): Promise<TokenAnswer> {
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
      return await oauth.exchange(name, { ...attempt, provider, client, code, configured: attempt.urls })
    } catch (error) {
      if (error instanceof RequestError) throw requestProblem(`The sign-in of ${name}`, error)
      if (!(error instanceof OAuthError)) throw error
      if (!error.clientRefused) throw new VaultError("BAD_SIGN_IN", `${name} refused the sign-in${error.note}. Start it again.`)
      if (grantClient.type === "app") {
        throw new VaultError("BAD_SIGN_IN", `${name} did not accept the sign-in app's client ID or secret. An admin needs to check them.`)
      }
      await store.dropRegistration(grantClient.clientId)
      throw new VaultError("BAD_SIGN_IN", `${name} did not recognize Cogpit. Start the sign-in again.`)
    }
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

  /** The attempt a state belongs to, spent by asking. */
  function take(state: string): Attempt {
    dropExpired()
    const attempt = attempts.get(state)
    attempts.delete(state)
    if (!attempt) throw spentState()
    return attempt
  }

  async function finish(params: CallbackParams): Promise<{ connector: VaultConnector; credential: Credential }> {
    const attempt = take(params.state)
    const { connector, server, client } = attempt
    const fromServer = params.iss === undefined ? !server.namesIssuer : params.iss === server.issuer
    if (!fromServer) throw new VaultError("BAD_SIGN_IN", `This answer did not come from the sign-in of ${connector.name}. Start it again.`)
    if (params.error === "access_denied") throw new VaultError("BAD_SIGN_IN", `The sign-in to ${connector.name} was cancelled.`)
    if (params.error !== undefined) {
      throw new VaultError("BAD_SIGN_IN", `${connector.name} refused the sign-in${errorCodeNote(params.error)}. Start it again.`)
    }
    if (!params.code || params.code.length > MAX_CODE_LENGTH) {
      throw new VaultError("BAD_SIGN_IN", `${connector.name} sent nothing to sign in with. Start it again.`)
    }

    const answer = await exchange(attempt, params.code)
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
    cancel(matches) {
      for (const [state, { connector, owner }] of attempts) {
        if (matches({ connectorId: connector.id, owner })) attempts.delete(state)
      }
    },
  }
}
