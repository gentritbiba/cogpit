import { namedUrl } from "./http"

/** What an authorization server says about itself (RFC 8414, or OpenID Connect discovery). */
export interface AuthServer {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string | null
  revocationEndpoint: string | null
  userinfoEndpoint: string | null
  /** Null when it does not say, which means `client_secret_basic`. */
  tokenAuthMethods: readonly string[] | null
  grantTypes: readonly string[] | null
  scopes: readonly string[]
  /** It names itself in the callback, so a callback without `iss` is not from it. */
  namesIssuer: boolean
}

export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []
}

function optionalStrings(value: unknown): string[] | null {
  return Array.isArray(value) ? strings(value) : null
}

function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, "") === b.replace(/\/$/, "")
}

/** What a server's metadata says, or null when it is not usable as `issuer`'s. */
export function authServer(metadata: Record<string, unknown>, issuer: URL, by: URL): AuthServer | null {
  const endpoint = (value: unknown) => namedUrl(value, by)?.href ?? null
  const authorizationEndpoint = endpoint(metadata.authorization_endpoint)
  const tokenEndpoint = endpoint(metadata.token_endpoint)
  if (typeof metadata.issuer !== "string" || !sameIssuer(metadata.issuer, issuer.href)) return null
  if (authorizationEndpoint === null || tokenEndpoint === null) return null
  return {
    issuer: metadata.issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: endpoint(metadata.registration_endpoint),
    revocationEndpoint: endpoint(metadata.revocation_endpoint),
    userinfoEndpoint: endpoint(metadata.userinfo_endpoint),
    tokenAuthMethods: optionalStrings(metadata.token_endpoint_auth_methods_supported),
    grantTypes: optionalStrings(metadata.grant_types_supported),
    scopes: strings(metadata.scopes_supported),
    namesIssuer: metadata.authorization_response_iss_parameter_supported === true,
  }
}
