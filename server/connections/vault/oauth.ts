import { createHash, randomBytes } from "node:crypto"
import { asRecord, isRecord } from "../../../shared/objects"
import { authServer, strings, type AuthServer } from "./authServer"
import { discard, fetchOnce, isLoopback, namedUrl, parseJson, RequestError, requestProblem, safeUrl, type Fetch } from "./http"
import { GOOGLE_ISSUER, SLACK_ENDED, SLACK_SERVER, slackTokens, type Provider } from "./providers"
import { MIN_SECRET_LENGTH, withoutSecrets } from "./redact"
import type { AuthMethod, Grant, Registration } from "./secrets"
import type { SmallRequests, SmallResponse } from "./smallRequest"
import { VaultError } from "./types"

/** The client side of MCP authorization: finding a service's sign-in, registering with it, and its token endpoint. */

const DISCOVERY_MS = 15_000
const TOKEN_MS = 30_000
const METADATA_REDIRECTS = 3
const MAX_AUTHORIZATION_SERVERS = 3
const CLIENT_NAME = "Cogpit"

/** How people sign in to one service. */
export interface ServiceSignIn {
  server: AuthServer
  /** What the token is to be good for; null for a service without protected resource metadata, which predates it. */
  resource: string | null
  scopes: readonly string[]
}

/** The client a request to a token endpoint is made as. */
export interface OAuthClient {
  clientId: string
  clientSecret: string | null
  authMethod: AuthMethod
}

export interface TokenAnswer {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  /** Null when the answer does not say: what was asked for. */
  scopes: string[] | null
  idToken: string | null
  /** The whole answer, for a provider's own fields. */
  body: Record<string, unknown>
}

/** Every error code there is a name for: RFC 6749, 7591 and 8707, then Slack's. */
const ERROR_CODES: ReadonlySet<unknown> = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope",
  "access_denied", "unsupported_response_type", "server_error", "temporarily_unavailable",
  "invalid_redirect_uri", "invalid_client_metadata", "invalid_software_statement", "unapproved_software_statement",
  "invalid_target",
  ...SLACK_ENDED,
  "invalid_code", "code_already_used", "bad_redirect_uri", "invalid_client_id", "bad_client_secret", "invalid_grant_type",
  "invalid_arguments", "ratelimited", "internal_error", "fatal_error", "service_unavailable",
])

/** A known error code in brackets, for a sentence. Nothing for any other: what a service makes up could be anything, a secret included. */
export function errorCodeNote(code: unknown): string {
  return ERROR_CODES.has(code) ? ` (${String(code)})` : ""
}

/** The sign-in answered with an error, such as `invalid_grant`. */
export class OAuthError extends Error {
  /** As errorCodeNote. */
  readonly note: string
  /** The login is over: no retry with it will ever work. */
  readonly ended: boolean
  /** The client itself is not accepted. Slack has its own names for that. */
  readonly clientRefused: boolean

  constructor(code: string) {
    const note = errorCodeNote(code)
    super(`The sign-in answered with an error${note}`)
    this.name = "OAuthError"
    this.note = note
    this.ended = code === "invalid_grant" || SLACK_ENDED.has(code)
    this.clientRefused = ["invalid_client", "unauthorized_client", "invalid_client_id", "bad_client_secret"].includes(code)
  }
}

// ── Reading what servers say ───────────────────────────────────────

export function splitScopes(value: unknown): string[] | null {
  return typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : null
}

/** A parameter of a `WWW-Authenticate` challenge. */
export function challengeParameter(headers: Headers, name: string): string | null {
  const header = headers.get("www-authenticate")
  const match = header && new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^\\s,"]+))`, "i").exec(header)
  return match ? match[1] ?? match[2] : null
}

/** What fits a header: anything else would break the request, or split it. */
export function isHeaderSafe(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,16384}$/.test(value)
}

/** A token or key, which travels in a header and must be possible to hide in an answer. */
export function isSecret(value: unknown): value is string {
  return isHeaderSafe(value) && value.length >= MIN_SECRET_LENGTH
}

function wellKnown(url: URL, name: string, path: string): URL {
  return new URL(`/.well-known/${name}${path === "/" ? "" : path}`, url.origin)
}

/** Whether a protected resource is the service, or what holds it. */
function coversService(resource: unknown, service: URL): boolean {
  const url = safeUrl(resource)
  if (!url || url.origin !== service.origin) return false
  const path = url.pathname.replace(/\/$/, "")
  return path === "" || service.pathname === path || service.pathname.startsWith(`${path}/`)
}

/** The JSON of an endpoint's answer. Throws the error it names, or that there is nothing usable in it. */
function answerBody(response: SmallResponse): Record<string, unknown> {
  const body = asRecord(parseJson(response.text))
  const code = body?.error
  if (typeof code === "string" && (response.status >= 400 || body?.ok === false)) {
    if (response.status >= 500) throw new RequestError("unreachable")
    throw new OAuthError(code)
  }
  if (!body || response.status >= 300) throw new RequestError("unreachable")
  return body
}

/** A token endpoint's answer, made at `now`. Throws as answerBody, or that the tokens in it are not usable. */
export function tokenAnswer(name: string, provider: Provider | null, response: SmallResponse, now: number): TokenAnswer {
  const body = answerBody(response)
  const tokens = provider === "slack" ? slackTokens(body) : body
  const type = tokens.token_type
  if (!isSecret(tokens.access_token) || (provider === null && typeof type === "string" && type.toLowerCase() !== "bearer")) {
    throw new VaultError("UPSTREAM", `${name} answered the sign-in with something Cogpit does not understand.`)
  }
  const expiresIn = Number(tokens.expires_in ?? NaN)
  return {
    accessToken: tokens.access_token,
    refreshToken: typeof tokens.refresh_token === "string" && tokens.refresh_token !== "" ? tokens.refresh_token : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null,
    scopes: splitScopes(tokens.scope),
    idToken: typeof tokens.id_token === "string" ? tokens.id_token : null,
    body,
  }
}

// ── The client ─────────────────────────────────────────────────────

/** How a client with a secret, or without one, shows who it is. */
export function chooseAuthMethod(server: AuthServer, clientSecret: string | null): AuthMethod {
  if (clientSecret === null) return "none"
  const methods = server.tokenAuthMethods ?? ["client_secret_basic"]
  if (methods.includes("client_secret_post")) return "client_secret_post"
  return methods.includes("client_secret_basic") ? "client_secret_basic" : "none"
}

function isAuthMethod(value: unknown): value is AuthMethod {
  return value === "client_secret_basic" || value === "client_secret_post" || value === "none"
}

export interface PkcePair {
  verifier: string
  challenge: string
}

export function pkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

export interface OAuth {
  /** How people sign in to the service at `url`. */
  discover(name: string, url: URL): Promise<ServiceSignIn>
  /** Google's or Slack's sign-in, which no service has to name. */
  providerServer(provider: Provider): Promise<AuthServer>
  register(name: string, request: RegisterRequest): Promise<Registration>
  exchange(name: string, request: CodeExchange): Promise<TokenAnswer>
  refresh(name: string, grant: Grant, client: OAuthClient, configured: readonly string[]): Promise<TokenAnswer>
  /** Best effort: the login is already gone here. */
  revoke(grant: Grant, client: OAuthClient, configured: readonly string[]): Promise<void>
  userinfo(endpoint: string, accessToken: string, configured: readonly string[]): Promise<Record<string, unknown> | null>
}

export interface RegisterRequest {
  server: AuthServer
  redirectUri: string
  scopes: readonly string[]
  /** The service's own addresses, which led here. */
  configured: readonly string[]
}

export interface CodeExchange {
  server: Pick<AuthServer, "tokenEndpoint">
  provider: Provider | null
  client: OAuthClient
  code: string
  redirectUri: string
  verifier: string
  resources: readonly string[]
  configured: readonly string[]
}

/** `fetch` is for the service itself, `request` for where it leads. */
export function createOAuth({ fetch, request, now }: { fetch: Fetch; request: SmallRequests; now: () => number }): OAuth {
  /** A metadata document, or null when the address has none. */
  async function metadata(url: URL, configured: URL): Promise<Record<string, unknown> | null> {
    const response = await request(url, [configured], {
      headers: { accept: "application/json" },
      timeoutMs: DISCOVERY_MS,
      redirects: METADATA_REDIRECTS,
    })
    if (response.status >= 500 || response.status === 429) throw new RequestError("unreachable")
    return response.status === 200 ? asRecord(parseJson(response.text)) : null
  }

  /** The first usable document. An address that fails only matters when no other has one. */
  async function firstMetadata<T>(
    configured: URL,
    urls: readonly URL[],
    read: (document: Record<string, unknown>) => T | null,
  ): Promise<T | null> {
    let failure: RequestError | null = null
    for (const url of urls) {
      try {
        const document = await metadata(url, configured)
        const found = document && read(document)
        if (found) return found
      } catch (error) {
        if (!(error instanceof RequestError)) throw error
        failure = error
      }
    }
    if (failure) throw failure
    return null
  }

  /** What an unauthenticated request is told about signing in; nothing when it is not told. */
  async function challenge(service: URL): Promise<{ metadata: URL | null; scopes: string[] }> {
    try {
      const response = await fetchOnce(fetch, service, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": CLIENT_NAME },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: CLIENT_NAME, version: "1.0.0" } },
        }),
        signal: AbortSignal.timeout(DISCOVERY_MS),
      })
      discard(response)
      if (response.status === 401) {
        return {
          metadata: namedUrl(challengeParameter(response.headers, "resource_metadata"), service),
          scopes: splitScopes(challengeParameter(response.headers, "scope")) ?? [],
        }
      }
    } catch {
      // The well-known addresses are asked next, and say what is wrong when nothing answers.
    }
    return { metadata: null, scopes: [] }
  }

  async function findServer(issuers: readonly string[], service: URL): Promise<AuthServer | null> {
    for (const issuer of issuers.slice(0, MAX_AUTHORIZATION_SERVERS)) {
      const url = namedUrl(issuer, service)
      if (!url) continue
      const path = url.pathname.replace(/\/$/, "")
      const addresses = [wellKnown(url, "oauth-authorization-server", path), wellKnown(url, "openid-configuration", path)]
      if (path !== "") addresses.push(new URL(`${path}/.well-known/openid-configuration`, url.origin))
      const server = await firstMetadata(service, addresses, (document) => {
        const found = authServer(document, url, service)
        return found && strings(document.code_challenge_methods_supported).includes("S256") ? found : null
      })
      if (server) return server
    }
    return null
  }

  async function discover(name: string, service: URL): Promise<ServiceSignIn> {
    const asked = await challenge(service)
    const described = await firstMetadata(
      service,
      [
        ...(asked.metadata ? [asked.metadata] : []),
        wellKnown(service, "oauth-protected-resource", service.pathname),
        wellKnown(service, "oauth-protected-resource", "/"),
      ],
      (document) => (strings(document.authorization_servers).length > 0 ? document : null),
    )
    const resource = described?.resource ?? null
    if (described && !coversService(resource, service)) {
      throw new VaultError("UPSTREAM", `${name} says its sign-in is for another address.`)
    }
    // Without the metadata, the service is its own authorization server, as the first MCP revision had it.
    const server = await findServer(described ? strings(described.authorization_servers) : [service.origin], service)
    if (!server) throw new VaultError("UPSTREAM", `${name} does not offer a sign-in Cogpit can use.`)
    const supported = strings(described?.scopes_supported)
    return {
      server,
      resource: typeof resource === "string" ? resource : null,
      scopes: supported.length > 0 ? supported : asked.scopes,
    }
  }

  function urls(configured: readonly string[]): URL[] {
    return configured.map((href) => new URL(href))
  }

  async function post(url: string, headers: Record<string, string>, body: string, configured: readonly string[]): Promise<SmallResponse> {
    return request(new URL(url), urls(configured), {
      method: "POST",
      headers: { accept: "application/json", ...headers },
      body,
      timeoutMs: TOKEN_MS,
    })
  }

  /** A form to an endpoint that asks which client it is from. */
  function postAs(client: OAuthClient, url: string, form: URLSearchParams, configured: readonly string[]): Promise<SmallResponse> {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" }
    if (client.authMethod === "client_secret_basic" && client.clientSecret !== null) {
      const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`
      headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`
    } else {
      form.set("client_id", client.clientId)
      if (client.authMethod === "client_secret_post" && client.clientSecret !== null) form.set("client_secret", client.clientSecret)
    }
    return post(url, headers, form.toString(), configured)
  }

  async function token(
    name: string,
    { provider, client, url, configured }: { provider: Provider | null; client: OAuthClient; url: string; configured: readonly string[] },
    form: URLSearchParams,
  ): Promise<TokenAnswer> {
    return tokenAnswer(name, provider, await postAs(client, url, form, configured), now())
  }

  function addResources(form: URLSearchParams, resources: readonly string[]): void {
    for (const resource of resources) form.append("resource", resource)
  }

  return {
    async discover(name, url) {
      try {
        return await discover(name, url)
      } catch (error) {
        throw error instanceof RequestError ? requestProblem(name, error) : error
      }
    },

    async providerServer(provider) {
      if (provider === "slack") return SLACK_SERVER
      const issuer = new URL(GOOGLE_ISSUER)
      try {
        const document = await metadata(wellKnown(issuer, "openid-configuration", "/"), issuer)
        const server = document && authServer(document, issuer, issuer)
        if (server) return server
      } catch (error) {
        if (error instanceof RequestError) throw requestProblem("Google's sign-in", error)
        throw error
      }
      throw new VaultError("UPSTREAM", "Google's sign-in did not answer as expected.")
    },

    async register(name, { server, redirectUri, scopes, configured }) {
      if (server.registrationEndpoint === null) {
        throw new VaultError("NO_APP", `${name} does not register Cogpit by itself. An admin needs to add a sign-in app for it.`)
      }
      const grantTypes = ["authorization_code", "refresh_token"].filter((type) => server.grantTypes?.includes(type) ?? true)
      const methods = server.tokenAuthMethods ?? ["client_secret_basic"]
      const wanted = (["none", "client_secret_post", "client_secret_basic"] as const).find((method) => methods.includes(method))
      let body: Record<string, unknown>
      try {
        const response = await post(server.registrationEndpoint, { "content-type": "application/json" }, JSON.stringify({
          client_name: CLIENT_NAME,
          application_type: isLoopback(new URL(redirectUri)) ? "native" : "web",
          redirect_uris: [redirectUri],
          grant_types: grantTypes,
          response_types: ["code"],
          token_endpoint_auth_method: wanted ?? "none",
          ...(scopes.length > 0 && { scope: scopes.join(" ") }),
        }), configured)
        if (response.status === 403) {
          const help = server.issuer === "https://api.figma.com" ? " For read-only access, connect Figma Files with a personal access token." : ""
          throw new VaultError("UPSTREAM", `${name} refused to register Cogpit (HTTP 403).${help}`)
        }
        body = answerBody(response)
      } catch (error) {
        if (error instanceof OAuthError) throw new VaultError("UPSTREAM", `${name} did not let Cogpit register${error.note}.`)
        throw error instanceof RequestError ? requestProblem(name, error) : error
      }
      const clientSecret = typeof body.client_secret === "string" && body.client_secret !== "" ? body.client_secret : null
      if (!isHeaderSafe(body.client_id) || (clientSecret !== null && !isHeaderSafe(clientSecret))) {
        throw new VaultError("UPSTREAM", `${name} registered Cogpit in a way Cogpit does not understand.`)
      }
      const secretExpires = Number(body.client_secret_expires_at ?? 0)
      const assigned = body.token_endpoint_auth_method
      return {
        issuer: server.issuer,
        redirectUri,
        clientId: body.client_id,
        clientSecret,
        authMethod: isAuthMethod(assigned) ? assigned : chooseAuthMethod(server, clientSecret),
        createdAt: now(),
        expiresAt: Number.isFinite(secretExpires) && secretExpires > 0 ? secretExpires * 1000 : null,
      }
    },

    async exchange(name, { server, provider, client, code, redirectUri, verifier, resources, configured }) {
      const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier })
      addResources(form, resources)
      return token(name, { provider, client, url: server.tokenEndpoint, configured }, form)
    },

    async refresh(name, grant, client, configured) {
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refreshToken ?? "" })
      addResources(form, grant.resources)
      return token(name, { provider: grant.provider, client, url: grant.tokenEndpoint, configured }, form)
    },

    async revoke(grant, client, configured) {
      if (grant.revocationEndpoint === null) return
      const form = new URLSearchParams({
        token: grant.refreshToken ?? grant.accessToken,
        token_type_hint: grant.refreshToken === null ? "access_token" : "refresh_token",
      })
      try {
        await postAs(client, grant.revocationEndpoint, form, configured)
      } catch {
        // The service keeps the grant until it expires; it is gone from here all the same.
      }
    },

    async userinfo(endpoint, accessToken, configured) {
      const response = await request(new URL(endpoint), urls(configured), {
        headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
        timeoutMs: DISCOVERY_MS,
      })
      const body = response.status === 200 ? withoutSecrets(parseJson(response.text), [accessToken]) : null
      return isRecord(body) ? body : null
    },
  }
}
