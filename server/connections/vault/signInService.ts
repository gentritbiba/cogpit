import { asRecord } from "../../../shared/objects"
import { parseJson, RequestError, requestProblem } from "./http"
import { isHeaderSafe, tokenAnswer, type TokenAnswer } from "./oauth"
import { providerLabel, type Provider } from "./providers"
import type { SmallRequests, SmallResponse } from "./smallRequest"
import { VaultError } from "./types"

/**
 * A sign-in service: Cogpit's own at auth.cogpit.dev, or a deployment of the
 * same Worker (packages/auth-relay). It signs people in to Google and Slack with
 * an app at each whose secret only it holds. The provider sends the browser to the service, which
 * keeps the one-time code until this server claims it with the sign-in's PKCE
 * verifier and proof that the person who signed in is here: the handle their
 * browser brought back to this computer, or the completion code they typed in.
 * Then it swaps the code for tokens. Renewing a login goes through it too.
 */

const SERVICE_MS = 15_000
/** How long the service's client ID is as good as asking again. */
const CLIENT_ID_FRESH_MS = 10 * 60_000

export type ServiceClaim =
  | { status: "pending" }
  /** The provider answered: the service waits for the proof. */
  | { status: "answered" }
  /** The proof was not the sign-in's; `left` more wrong ones end it. */
  | { status: "wrong"; left: number }
  /** The service asked to be asked less often, after this long when it said. */
  | { status: "busy"; retryAfterMs: number | null }
  /** Claimed already, or over: nothing more will come. */
  | { status: "gone" }
  /** The provider's sign-in page sent the person back with an error, such as `access_denied`. */
  | { status: "refused"; error: string }
  /** The code was spent, but the provider could not swap it: only a new sign-in helps. */
  | { status: "failed" }
  | { status: "signed-in"; answer: TokenAnswer }

export interface SignInService {
  /** The client ID of the service's app at `provider`, which Google's id tokens are for. */
  clientId(url: string, provider: Provider): Promise<string>
  /**
   * Tells the service a sign-in with this id and PKCE challenge, for these
   * scopes, is on its way; `returnTo` is where on loopback the browser takes the
   * handle back to, or null for a completion code.
   */
  start(url: string, provider: Provider, sign: { id: string; challenge: string; scopes: readonly string[]; returnTo: string | null }): Promise<void>
  /** Throws a RequestError while the service cannot be reached, and an OAuthError for the provider's refusal of the code. */
  claim(name: string, url: string, provider: Provider, sign: { id: string; verifier: string; proof: string }): Promise<ServiceClaim>
  /** As a token endpoint's refresh: throws a RequestError or an OAuthError. */
  refresh(name: string, url: string, provider: Provider, refreshToken: string): Promise<TokenAnswer>
}

/** How sentences name the service at `url`. */
export function serviceName(url: string): string {
  return `The sign-in service at ${new URL(url).host}`
}

/** Where the provider sends the browser back to, which must be registered with the service's app. */
export function serviceCallback(url: string, provider: Provider): string {
  return `${url}/${provider}/callback`
}

/** Where the browser goes to sign in: the service asks the provider from there, for that browser alone. */
export function serviceBegin(url: string, provider: Provider, id: string): string {
  return `${url}/${provider}/begin?id=${id}`
}

/** The provider does not accept the service's app: nothing a person here can fix. */
export function serviceRefused(url: string, provider: Provider): VaultError {
  const label = providerLabel(provider)
  return new VaultError("UPSTREAM", `${serviceName(url)} is not set up right: ${label} did not accept its app. Try again later, or use a ${label} app of your own.`)
}

/** How long `Retry-After` says to wait, in either of its forms: seconds, or an HTTP date. Null for none, or one already past. */
export function retryAfterMs(value: string | null, now: number): number | null {
  const text = value?.trim() ?? ""
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

export function createSignInService({ request, now }: { request: SmallRequests; now: () => number }): SignInService {
  const clientIds = new Map<string, { until: number; clientId: string }>()

  function send(url: string, path: string, body?: Record<string, string>): Promise<SmallResponse> {
    const base = new URL(url)
    return request(new URL(path, base), [base], {
      ...(body && { method: "POST" as const, body: JSON.stringify(body) }),
      headers: { accept: "application/json", ...(body && { "content-type": "application/json" }) },
      timeoutMs: SERVICE_MS,
    })
  }

  /** An answer of the service's own, not one that it is busy or broken. */
  async function answered(url: string, path: string, body?: Record<string, string>): Promise<SmallResponse> {
    const response = await send(url, path, body)
    if (response.status === 429) throw new RequestError("busy")
    if (response.status >= 500) throw new RequestError("unreachable")
    return response
  }

  /** A step that has to work for the sign-in to start. */
  async function needed<T>(url: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step()
    } catch (error) {
      throw error instanceof RequestError ? requestProblem(serviceName(url), error) : error
    }
  }

  return {
    async clientId(url, provider) {
      const key = `${provider} ${url}`
      const known = clientIds.get(key)
      if (known && known.until > now()) return known.clientId
      const clientId = await needed(url, async () => {
        const response = await answered(url, `/${provider}/config`)
        const found = response.status === 200 ? asRecord(parseJson(response.text))?.clientId : null
        if (!isHeaderSafe(found) || found.length > 512) throw new VaultError("UPSTREAM", `${serviceName(url)} did not answer as expected.`)
        return found
      })
      clientIds.set(key, { until: now() + CLIENT_ID_FRESH_MS, clientId })
      return clientId
    },

    async start(url, provider, { id, challenge, scopes, returnTo }) {
      await needed(url, async () => {
        const response = await answered(url, `/${provider}/start`, { id, challenge, scope: scopes.join(" "), returnTo: returnTo ?? "" })
        if (response.status !== 204) throw new VaultError("UPSTREAM", `${serviceName(url)} did not take the sign-in. Start it again.`)
      })
    },

    async claim(name, url, provider, { id, verifier, proof }) {
      const response = await send(url, `/${provider}/claim`, { id, codeVerifier: verifier, proof })
      if (response.status === 429) return { status: "busy", retryAfterMs: retryAfterMs(response.headers.get("retry-after"), now()) }
      if (response.status >= 500) throw new RequestError("unreachable")
      const body = asRecord(parseJson(response.text))
      if (response.status === 202) return { status: body?.status === "answered" ? "answered" : "pending" }
      if (response.status === 410) return { status: "gone" }
      if (response.status === 403 && body?.status === "wrong") return { status: "wrong", left: typeof body.left === "number" ? body.left : 0 }
      if (response.status === 200 && body?.status === "failed") return { status: "failed" }
      if (response.status === 200 && body?.status === "error") {
        return { status: "refused", error: typeof body.error === "string" ? body.error : "server_error" }
      }
      return { status: "signed-in", answer: tokenAnswer(name, provider, response, now()) }
    },

    async refresh(name, url, provider, refreshToken) {
      return tokenAnswer(name, provider, await answered(url, `/${provider}/token`, { refresh_token: refreshToken }), now())
    },
  }
}
