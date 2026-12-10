import { isRecord } from "../../../shared/objects"
import type { AuthServer } from "./authServer"
import { isLoopback, safeUrl } from "./http"
import { VaultError, type VaultConnector } from "./types"

/** Where Google and Slack differ from an ordinary MCP sign-in. */

export type Provider = NonNullable<VaultConnector["provider"]>

export const GOOGLE_ISSUER = "https://accounts.google.com"

export const SLACK_SERVER: AuthServer = {
  issuer: "https://mcp.slack.com",
  authorizationEndpoint: "https://slack.com/oauth/v2_user/authorize",
  tokenEndpoint: "https://slack.com/api/oauth.v2.user.access",
  registrationEndpoint: null,
  revocationEndpoint: null,
  userinfoEndpoint: null,
  tokenAuthMethods: ["client_secret_post"],
  grantTypes: null,
  scopes: [],
  namesIssuer: false,
}

const HOSTS: Record<Provider, { label: string; domain: string }> = {
  google: { label: "Google", domain: "googleapis.com" },
  slack: { label: "Slack", domain: "slack.com" },
}

export function providerLabel(provider: Provider): string {
  return HOSTS[provider].label
}

/**
 * A service's address. One that signs in with Google or Slack must be theirs:
 * the sign-in page names only Google or Slack, so a login given there may not
 * go to an address it never mentioned.
 */
export function serviceUrl(connector: VaultConnector, slug: string): URL {
  const service = connector.services.find((candidate) => candidate.slug === slug)
  if (!service) throw new VaultError("BAD_REQUEST", `${connector.name} has no service called ${slug}.`)
  const url = safeUrl(service.url)
  if (!url) throw new VaultError("BAD_REQUEST", `${connector.name} needs an https address.`)
  if (connector.provider === null) return url
  const { label, domain } = HOSTS[connector.provider]
  if (url.protocol !== "https:" || isLoopback(url) || !url.hostname.endsWith(`.${domain}`)) {
    throw new VaultError("BAD_REQUEST", `A ${label} sign-in only works with ${label}'s own services (${domain}).`)
  }
  return url
}

const SIGN_IN_HOSTS: Record<Provider, readonly string[]> = {
  google: ["accounts.google.com", "oauth2.googleapis.com"],
  slack: ["slack.com", "mcp.slack.com"],
}

/**
 * Whether a service sends people to a provider's own sign-in without being set
 * up as that provider's. Any service could name Google in its metadata and
 * collect what people give to Google.
 */
export function borrowsProvider(server: Pick<AuthServer, "issuer" | "authorizationEndpoint" | "tokenEndpoint">): boolean {
  const hosts = new Set(Object.values(SIGN_IN_HOSTS).flat())
  return [server.issuer, server.authorizationEndpoint, server.tokenEndpoint].some((address) => hosts.has(new URL(address).hostname))
}

const SCOPE_LABELS: readonly [RegExp, string][] = [
  [/^gmail\b/, "Gmail"],
  [/^calendar\b/, "Google Calendar"],
  [/^drive\b/, "Google Drive"],
  [/^documents\b/, "Google Docs"],
  [/^spreadsheets\b/, "Google Sheets"],
  [/^presentations\b/, "Google Slides"],
  [/^chat\b/, "Google Chat"],
  [/^tasks\b/, "Google Tasks"],
  [/^(?:contacts|directory)\b/, "Google Contacts"],
  [/^analytics\b/, "Google Analytics"],
  [/^webmasters\b/, "Google Search Console"],
  [/^userinfo\.profile$/, "your profile"],
]

function scopeLabel(scope: string): string {
  if (scope === "https://mail.google.com/") return "Gmail"
  const name = scope.replace("https://www.googleapis.com/auth/", "")
  return SCOPE_LABELS.find(([pattern]) => pattern.test(name))?.[1] ?? name
}

const IDENTITY_SCOPES = new Set(["openid", "email", "profile"])

/** Google lets people untick what they grant: what a sign-in was asked for and not given, or null. */
export function googleScopeProblem(requested: readonly string[], granted: readonly string[]): string | null {
  const missing = requested.filter((scope) => !IDENTITY_SCOPES.has(scope) && !granted.includes(scope))
  if (missing.length === 0) return null
  const labels = new Intl.ListFormat("en").format(new Set(missing.map(scopeLabel)))
  return `Google was not given access to ${labels}. Connect again and tick every box.`
}

/** Slack puts a person's token under `authed_user`, or at the top. */
export function slackTokens(body: Record<string, unknown>): Record<string, unknown> {
  const person = body.authed_user
  return isRecord(person) && typeof person.access_token === "string" ? person : body
}

export function slackTeam(body: Record<string, unknown>): string | null {
  return isRecord(body.team) && typeof body.team.name === "string" ? body.team.name : null
}

/** What Slack calls a refresh or token that will never work again. */
export const SLACK_ENDED: ReadonlySet<string> = new Set([
  "invalid_refresh_token", "token_revoked", "token_expired", "invalid_auth", "account_inactive",
])
