import { SERVICE_RETURN_PATH } from "../../../shared/contracts/connections"
import { GOOGLE_SCOPES, googleScopeName } from "../../../shared/googleScopes"
import { page } from "./page"
import type { Outcome } from "./signIn"

/**
 * Cogpit's sign-in service: Google's sign-in through Cogpit's own Google app,
 * whose client secret only this Worker holds, so Google works in every Cogpit
 * without an app of its own.
 *
 * A Cogpit may run on 127.0.0.1, a LAN, a hub device or behind a tunnel, so
 * Google sends the browser here rather than back to it. The Worker builds the
 * request to Google itself, for no scope Cogpit does not use, and only for the
 * browser that first opened it. It keeps the one-time code, ten minutes at
 * most, until the Cogpit that started the sign-in claims it with the PKCE
 * verifier only it holds, and with proof that the person who signed in is at
 * that Cogpit: a handle sent back to it through the browser on its own
 * computer, or a completion code the person typed into it. Then it swaps the
 * code for tokens, hands them over once and forgets the sign-in. It also
 * renews sign-ins. It keeps no token and logs nothing. Only servers call its
 * API: nothing here answers a browser's script.
 */

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
export const GOOGLE_AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth"
const GOOGLE_ISSUER = "https://accounts.google.com"
export const MAX_BODY_BYTES = 4096
const MAX_GOOGLE_ANSWER = 64 * 1024
const MAX_SCOPES = 64
const CONFIG_MAX_AGE_S = 300
/** Google's whole answer, read to its end, within this: Cogpit gives up on a request after 15 seconds. */
export const GOOGLE_EXCHANGE_MS = 10_000
const COOKIE_MAX_AGE_S = 600

/** A sign-in's id: 32 random bytes in base64url, as is an S256 challenge. */
const ID = /^[A-Za-z0-9_-]{43}$/
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
/** An authorization code or refresh token: one line of printable ASCII. */
const CREDENTIAL = /^[\x21-\x7e]{1,2048}$/
const ERROR_CODE = /^[a-z_]{1,64}$/
/** A handle, or a completion code as Cogpit sends it on: none until it has one. */
const PROOF = /^[A-Za-z0-9_-]{0,64}$/
/** Where a Cogpit on the browser's own computer takes the handle back: nowhere else. */
const RETURN_TO = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):[0-9]{1,5}${SERVICE_RETURN_PATH}$`)
/** A completion code's letters: none that reads like another. */
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
const CODE_LENGTH = 6
/** What Cogpit reads of Google's token answer; nothing else is passed on. */
const TOKEN_FIELDS = ["access_token", "expires_in", "refresh_token", "scope", "token_type", "id_token", "error"]

/** The parts of a Durable Object namespace used here, so the Worker builds without Cloudflare's type package. */
export interface SignInNamespace {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> }
}

/** Cloudflare's rate limiting binding. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/**
 * Each counts requests per address, but `NEW_SIGN_INS`, which counts every
 * start. Cloudflare counts each at every location on its own: they bound what
 * one location takes, not the whole service.
 */
export interface Limits {
  START_LIMIT?: RateLimiter
  NEW_SIGN_INS?: RateLimiter
  CLAIM_LIMIT?: RateLimiter
  TOKEN_LIMIT?: RateLimiter
  BROWSER_LIMIT?: RateLimiter
}

export interface Env extends Limits {
  /** The client ID of Cogpit's Google app. It is public: every sign-in page shows it. */
  GOOGLE_CLIENT_ID: string
  /** Its secret, set with `wrangler secret put GOOGLE_CLIENT_SECRET`. Until it is, the service answers 503. */
  GOOGLE_CLIENT_SECRET?: string
  /** One Durable Object per sign-in under way. */
  SIGN_INS: SignInNamespace
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>
type Ready = Env & { GOOGLE_CLIENT_SECRET: string }
interface Route {
  handle: (request: Request, env: Ready) => Promise<Response>
  /** The limits it counts against, as `[binding, whether to count by address]`. */
  limits: readonly [keyof Limits, boolean][]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } })
}

const invalid = () => json(400, { error: "invalid_request" })
const unavailable = () => json(502, { error: "temporarily_unavailable" })

/** At most `max` bytes of a body, or null for more. Throws when it breaks off, or `signal` aborts first. */
async function boundedText(body: ReadableStream<Uint8Array> | null, max: number, signal?: AbortSignal): Promise<string | null> {
  if (!body) return ""
  const reader = body.getReader()
  const stop = () => void reader.cancel().catch(() => {})
  signal?.addEventListener("abort", stop, { once: true })
  try {
    return await readAll(reader, max)
  } finally {
    signal?.removeEventListener("abort", stop)
    signal?.throwIfAborted()
  }
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, max: number): Promise<string | null> {
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return null
    }
    parts.push(value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function parse(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * A server's JSON with exactly `names`, each a string. A browser's request, which
 * names its origin, gets nothing: no page may use the service from someone's browser.
 */
async function fields<K extends string>(request: Request, names: readonly K[]): Promise<Record<K, string> | Response> {
  if (request.headers.has("origin")) return json(403, { error: "invalid_request" })
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json(415, { error: "invalid_request" })
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json(413, { error: "invalid_request" })
  const body = parse(await boundedText(request.body, MAX_BODY_BYTES))
  if (!isRecord(body)) return invalid()
  const keys = Object.keys(body)
  if (keys.length !== names.length || !names.every((name) => typeof body[name] === "string")) return invalid()
  return body as Record<K, string>
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** The S256 challenge of a verifier. */
async function challengeOf(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))
}

/** Whether every scope is one a Cogpit preset asks for. Nothing else is asked of Google, or handed over. */
export function allowedScopes(scope: string): boolean {
  const scopes = scope.split(" ")
  return scopes.length > 0 && scopes.length <= MAX_SCOPES && scopes.every((each) => GOOGLE_SCOPES.has(each))
}

/** Whether Google granted nothing this sign-in did not ask for, `email` and its long name alike. */
function withinAsked(granted: string, asked: string): boolean {
  const names = new Set(asked.split(" ").map(googleScopeName))
  return granted.split(" ").every((scope) => names.has(googleScopeName(scope)))
}

function completionCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join("")
}

/** One request to the Durable Object of the sign-in `id`. */
function signIn(env: Env, id: string, action: "start" | "begin" | "answer" | "take", body: Record<string, string>): Promise<Response> {
  const stub = env.SIGN_INS.get(env.SIGN_INS.idFromName(id))
  return stub.fetch(`https://sign-in/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

function callbackUrl(request: Request): string {
  return `${new URL(request.url).origin}/google/callback`
}

/** The cookie that tells the browser a sign-in was begun in. */
function cookieName(id: string): string {
  return `__Host-sign-in-${id}`
}

function cookieOf(request: Request, name: string): string {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = pair.trim().split("=")
    if (key === name) return value.join("=")
  }
  return ""
}

function setCookie(id: string, value: string, maxAge: number): string {
  return `${cookieName(id)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`
}

export function createRelay(google: Fetch): (request: Request, env: Env) => Promise<Response> {
  function postForm(url: string, form: Record<string, string>, signal: AbortSignal): Promise<Response> {
    return google(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal,
    })
  }

  /**
   * Google's token endpoint, as Cogpit's app. Its answer goes back as Google gave
   * it, less what Cogpit does not read, unless it grants a scope Cogpit does not
   * use, or one `asked` did not ask for: then it is dropped here. Nothing is
   * revoked, as revoking would end the same grant in every other Cogpit too.
   * Null when Google could not be reached or did not answer.
   */
  async function token(form: Record<string, string>, env: Ready, asked: string | null): Promise<Response | null> {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), GOOGLE_EXCHANGE_MS)
    let status: number
    let answer: unknown
    try {
      const response = await postForm(GOOGLE_TOKEN_URL, { ...form, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }, deadline.signal)
      status = response.status
      answer = parse(await boundedText(response.body, MAX_GOOGLE_ANSWER, deadline.signal))
    } catch {
      // Unreachable, cut off mid-answer, or too slow.
      return null
    } finally {
      clearTimeout(timer)
    }
    if (status >= 500 || status === 429 || !isRecord(answer)) return null
    if (status === 200) {
      const granted = answer.scope
      if (typeof granted !== "string" || !allowedScopes(granted) || (asked !== null && !withinAsked(granted, asked))) return json(400, { error: "invalid_scope" })
    }
    return json(status, Object.fromEntries(TOKEN_FIELDS.flatMap((name) => (name in answer ? [[name, answer[name]]] : []))))
  }

  const routes: Record<string, Route> = {
    "GET /google/config": {
      limits: [],
      handle: async (_request, env) => json(200, { clientId: env.GOOGLE_CLIENT_ID }, { "cache-control": `public, max-age=${CONFIG_MAX_AGE_S}` }),
    },

    /**
     * Cogpit is about to send someone here: what to ask Google for, the challenge
     * that tells its claim from anyone else's, and, for a Cogpit on the browser's
     * own computer, where the browser takes the handle back to.
     */
    "POST /google/start": {
      limits: [["START_LIMIT", true], ["NEW_SIGN_INS", false]],
      handle: async (request, env) => {
        const body = await fields(request, ["id", "challenge", "scope", "returnTo"])
        if (body instanceof Response) return body
        if (!ID.test(body.id) || !ID.test(body.challenge) || (body.returnTo !== "" && !RETURN_TO.test(body.returnTo))) return invalid()
        if (!allowedScopes(body.scope)) return json(400, { error: "invalid_scope" })
        const started = await signIn(env, body.id, "start", { challenge: body.challenge, scope: body.scope, returnTo: body.returnTo })
        return started.status === 201 ? new Response(null, { status: 204 }) : json(409, { error: "invalid_request" })
      },
    },

    /** Where Cogpit sends the browser: Google's page, asked for here, for this browser alone. */
    "GET /google/begin": {
      limits: [["BROWSER_LIMIT", true]],
      handle: async (request, env) => {
        const id = new URL(request.url).searchParams.get("id") ?? ""
        if (!ID.test(id)) return page("invalid")
        const candidate = base64url(crypto.getRandomValues(new Uint8Array(32)))
        const begun = await signIn(env, id, "begin", { browser: cookieOf(request, cookieName(id)), candidate })
        if (begun.status === 410) return page("over")
        if (begun.status === 409) return page("answered")
        if (begun.status !== 200) return page("elsewhere")
        const { challenge, scope, browser } = await begun.json() as Record<string, string>
        const google = new URL(GOOGLE_AUTHORIZATION_URL)
        for (const [name, value] of Object.entries({
          response_type: "code",
          client_id: env.GOOGLE_CLIENT_ID,
          redirect_uri: callbackUrl(request),
          state: id,
          scope,
          code_challenge: challenge,
          code_challenge_method: "S256",
          access_type: "offline",
          prompt: "consent",
          include_granted_scopes: "false",
        })) google.searchParams.set(name, value)
        return new Response(null, {
          status: 302,
          headers: { location: google.href, "set-cookie": setCookie(id, browser, COOKIE_MAX_AGE_S), "cache-control": "no-store", "referrer-policy": "no-referrer" },
        })
      },
    },

    "GET /google/callback": {
      limits: [["BROWSER_LIMIT", true]],
      handle: async (request, env) => {
        const query = new URL(request.url).searchParams
        const id = query.get("state") ?? ""
        const code = query.get("code")
        const error = query.get("error")
        const iss = query.get("iss")
        const scope = query.get("scope")
        if (!ID.test(id) || (iss !== null && iss !== GOOGLE_ISSUER)) return page("invalid")
        let outcome: Outcome
        if (code !== null && error === null && CREDENTIAL.test(code)) outcome = scope === null || allowedScopes(scope) ? { code } : { error: "invalid_scope" }
        else if (error !== null && ERROR_CODE.test(error)) outcome = { error }
        else return page("invalid")
        const handle = base64url(crypto.getRandomValues(new Uint8Array(32)))
        const completion = completionCode()
        const kept = await signIn(env, id, "answer", { ...outcome, browser: cookieOf(request, cookieName(id)), handle, completion })
        if (kept.status === 410) return page("over")
        if (kept.status === 409) return page("answered")
        if (kept.status === 403) return page("elsewhere")
        const { returnTo } = await kept.json() as { returnTo: string | null }
        const forget = setCookie(id, "", 0)
        if ("error" in outcome) {
          const shown = page(outcome.error === "access_denied" ? "cancelled" : "refused")
          shown.headers.append("set-cookie", forget)
          return shown
        }
        if (returnTo === null) {
          const shown = page("code", completion)
          shown.headers.append("set-cookie", forget)
          return shown
        }
        // Back to this computer's own Cogpit: a browser elsewhere reaches its own computer's, never the one that started it.
        const back = new URL(returnTo)
        back.searchParams.set("id", id)
        back.searchParams.set("handle", handle)
        return new Response(null, { status: 302, headers: { location: back.href, "set-cookie": forget, "cache-control": "no-store", "referrer-policy": "no-referrer" } })
      },
    },

    /**
     * Pending; answered, waiting for the proof; a wrong proof; gone; Google's
     * refusal at its page; or the code swapped for tokens, once the proof came
     * with the verifier. The code is spent by then: a swap that fails is final.
     */
    "POST /google/claim": {
      limits: [["CLAIM_LIMIT", true]],
      handle: async (request, env) => {
        const body = await fields(request, ["id", "codeVerifier", "proof"])
        if (body instanceof Response) return body
        if (!ID.test(body.id) || !VERIFIER.test(body.codeVerifier) || !PROOF.test(body.proof)) return invalid()
        const taken = await signIn(env, body.id, "take", { challenge: await challengeOf(body.codeVerifier), proof: body.proof })
        if (taken.status === 202) {
          const { answered } = await taken.json() as { answered: boolean }
          return json(202, { status: answered ? "answered" : "pending" })
        }
        if (taken.status === 401) return json(403, { status: "wrong", ...await taken.json() as { left: number } })
        // A verifier that is not the sign-in's own is told no more than one for a sign-in that is over.
        if (taken.status !== 200) return json(410, { status: "gone" })
        const { outcome, scope } = await taken.json() as { outcome: Outcome; scope: string }
        if ("error" in outcome) return json(200, { status: "error", error: outcome.error })
        const swapped = await token({
          grant_type: "authorization_code",
          code: outcome.code,
          code_verifier: body.codeVerifier,
          redirect_uri: callbackUrl(request),
        }, env, scope)
        return swapped ?? json(200, { status: "failed" })
      },
    },

    "POST /google/token": {
      limits: [["TOKEN_LIMIT", true]],
      handle: async (request, env) => {
        const body = await fields(request, ["refresh_token"])
        if (body instanceof Response) return body
        if (!CREDENTIAL.test(body.refresh_token)) return invalid()
        return await token({ grant_type: "refresh_token", refresh_token: body.refresh_token }, env, null) ?? unavailable()
      },
    },
  }

  /** Whether `route` may go on: every limit it counts against still has room. */
  async function withinLimits(route: Route, request: Request, env: Env): Promise<boolean> {
    const address = request.headers.get("cf-connecting-ip") ?? "unknown"
    for (const [binding, byAddress] of route.limits) {
      const limiter = env[binding]
      if (limiter && !(await limiter.limit({ key: byAddress ? address : "all" })).success) return false
    }
    return true
  }

  return async (request, env) => {
    const { pathname } = new URL(request.url)
    const route = routes[`${request.method} ${pathname}`]
    if (!route) {
      const known = Object.keys(routes).some((key) => key.endsWith(` ${pathname}`))
      return json(known ? 405 : 404, { error: known ? "method_not_allowed" : "not_found" })
    }
    const secret = env.GOOGLE_CLIENT_SECRET
    if (!env.GOOGLE_CLIENT_ID || !secret) return json(503, { error: "temporarily_unavailable" })
    if (!(await withinLimits(route, request, env))) {
      return request.method === "GET" ? page("busy") : json(429, { error: "slow_down" }, { "retry-after": "60" })
    }
    return route.handle(request, { ...env, GOOGLE_CLIENT_SECRET: secret })
  }
}
