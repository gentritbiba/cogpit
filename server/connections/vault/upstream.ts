import { isRecord } from "../../../shared/objects"
import { inScope, type CallScope } from "./callScope"
import {
  discard,
  fetchOnce,
  isFaithfulRedirect,
  isRedirect,
  parseJson,
  redirectTarget,
  RequestError,
  requestProblem,
  responseChunks,
  responseText,
  safeUrl,
  type Fetch,
} from "./http"
import { challengeParameter } from "./oauth"
import { messageWithoutSecrets, MIN_SECRET_LENGTH, withoutSecrets } from "./redact"
import { createSseParser } from "./sse"
import { upstreamTool } from "./toolLists"
import { VaultError, type CallOptions, type UpstreamAnswer, type UpstreamInput, type UpstreamResult, type UpstreamTool } from "./types"

/**
 * A small MCP client over Streamable HTTP. It speaks both eras: the sessions of
 * 2025-03-26 to 2025-11-25, and the stateless requests of 2026-07-28, which are
 * all Google has and what a service that refuses `initialize` is asked with.
 */

/** What a request carries to say whose it is. */
export interface LoginHeader {
  name: string
  value: string
  /** The part of `value` that must never come back in an answer. */
  secret: string
}

/** The login behind a target, kept by whoever stores it. */
export interface Login {
  /** Null for a service that needs none. Throws when there is no login to use. */
  current(): Promise<LoginHeader | null>
  /** The service refused `refused`: another header worth one retry, or null. Throws when the login is over. */
  renew(refused: LoginHeader | null): Promise<LoginHeader | null>
  /** The service refuses this login for good, `said` being its own reason when it gave one. Resolves what to tell the person. */
  end(said?: ServiceRefusal | null): Promise<VaultError>
  /**
   * Set for a login being tried, whose end() shows the service's reason: every
   * secret behind it, none of which that reason may carry. Without it, no
   * refusal is read for a reason.
   */
  readonly refusalSecrets?: readonly string[]
  /** Told the moment the service refuses, before its reason is read, which a deadline may cut short. */
  refusing?(): void
}

/** Why a service refused a login: its own sentence and the codes it gave, both cleaned for showing. */
export interface ServiceRefusal {
  said: string | null
  codes: string[]
}

/** What `who` said when it refused, for the person: its sentence and codes, already cleaned. */
export function refusalDetail(who: string, { said, codes }: ServiceRefusal): string | null {
  const coded = codes.length === 0 ? "" : ` (${codes.join(", ")})`
  if (said !== null) return `${who} said: "${said}"${coded}`
  return coded === "" ? null : `${who} answered${coded}.`
}

export interface UpstreamTarget {
  /** The service, as the person knows it. */
  name: string
  url: URL
  /** Asked the 2026-07-28 way from the start. */
  stateless: boolean
  /** Whose session this is: one per login and address. */
  holder: string
  login: Login
}

export interface UpstreamLimits {
  firstByteMs: number
  listMs: number
  callMs: number
  idleMs: number
  responseBytes: number
  sessions: number
}

const LIMITS: UpstreamLimits = {
  firstByteMs: 60_000,
  listMs: 60_000,
  callMs: 10 * 60_000,
  idleMs: 5 * 60_000,
  responseBytes: 25 * 1024 * 1024,
  sessions: 256,
}

/** A note to a service nobody waits for. */
const NOTE_MS = 5_000
const MAX_REDIRECTS = 3
const MAX_PAGES = 50
const MAX_TOOLS = 2_000
const MAX_INPUT_ROUNDS = 3
const MAX_FORMS = 10
const MAX_ERROR_TEXT = 4_000
/** A refusal's reason is read no further, nor longer, than this. */
const MAX_REFUSAL_BYTES = 16_384
const REFUSAL_READ_MS = 2_000
const MAX_REFUSAL_TEXT = 240
const MAX_REFUSAL_CODES = 3

const CLIENT_INFO = { name: "Cogpit", version: "1.0.0" }
const OFFERED_VERSION = "2025-11-25"
const SESSION_VERSIONS: ReadonlySet<unknown> = new Set(["2025-03-26", "2025-06-18", "2025-11-25"])
const STATELESS_VERSION = "2026-07-28"
const STATELESS_META = {
  "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
}
/** What only a 2026-07-28 service answers to `initialize`: header mismatch, missing capability, unsupported version, no such method. */
const STATELESS_ONLY: ReadonlySet<number> = new Set([-32020, -32021, -32022, -32601])
const METHOD_NOT_FOUND = -32601
const URL_INPUT_REQUIRED = -32042

interface RpcError {
  code: number
  message: string
  data?: unknown
}

type Answer = { result: Record<string, unknown> } | { error: RpcError }

type Hooks = Pick<CallOptions, "onProgress" | "onInput">

interface Session {
  holder: string
  url: URL
  stateless: boolean
  /** What `initialize` settled on; null before it, and for a stateless service. */
  version: string | null
  id: string | null
  /** The header last sent, for the goodbye. */
  header: LoginHeader | null
  active: number
  usedAt: number
}

/** The service no longer knows the session. */
class SessionGone extends Error {}

export interface Upstream {
  listTools(target: UpstreamTarget, signal: AbortSignal | null): Promise<UpstreamTool[]>
  callTool(target: UpstreamTarget, tool: { name: string; arguments: Record<string, unknown> }, options: CallOptions): Promise<UpstreamResult>
  /** Closes the sessions of one login. */
  drop(holder: string): void
  /** Closes every session; notes on their way out land or time out first. */
  close(): Promise<void>
}

function upstream(message: string): VaultError {
  return new VaultError("UPSTREAM", message)
}

function rpcError(value: unknown): RpcError | null {
  if (!isRecord(value) || typeof value.code !== "number") return null
  return { code: value.code, message: typeof value.message === "string" ? value.message : "", data: value.data }
}

/** A JSON-RPC message's answer to the request `id`; null when it is something else. */
function answerTo(message: unknown, id: number): Answer | null {
  if (!isRecord(message) || message.method !== undefined || message.id !== id) return null
  const error = rpcError(message.error)
  if (error) return { error }
  return isRecord(message.result) ? { result: message.result } : null
}

/** A value for a 2026-07-28 header, which must be plain text. */
function headerValue(text: string): string {
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(text) && !text.startsWith("=?base64?")
    ? text
    : `=?base64?${Buffer.from(text).toString("base64")}?=`
}

function elicitedInput(params: unknown): UpstreamInput | null {
  if (!isRecord(params)) return null
  const message = typeof params.message === "string" ? params.message : ""
  if (params.mode === "url") {
    const url = safeUrl(params.url)
    return url?.protocol === "https:" ? { mode: "url", message, url: url.href } : null
  }
  if (params.mode !== undefined && params.mode !== "form") return null
  return { mode: "form", message, ...(isRecord(params.requestedSchema) && { requestedSchema: params.requestedSchema }) }
}

function toResult(result: Record<string, unknown>): UpstreamResult {
  return {
    content: Array.isArray(result.content) ? result.content : [],
    ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }),
    ...(typeof result.isError === "boolean" && { isError: result.isError }),
  }
}

/** A refusal the agent can act on, such as a missing argument, reaches it the way a failed tool does. */
function toErrorResult(name: string, error: RpcError): UpstreamResult {
  const text = error.message.slice(0, MAX_ERROR_TEXT) || `${name} could not run this tool.`
  return { content: [{ type: "text", text }], isError: true }
}

/**
 * A service's own sentence as one plain line a person can read: no control or
 * direction characters to hide where it ends, no quotes to close the ones it
 * is shown in, cut short. Null when nothing readable is left.
 */
function shownText(text: string, secrets: readonly string[]): string | null {
  const plain = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/["\u201c\u201d]/g, "'").replace(/\s+/g, " ").trim()
  // Taken out again after cleaning, which could have made one out of something else, and before cutting it short.
  const safe = String(withoutSecrets(plain, secrets))
  if (safe === "") return null
  return safe.length > MAX_REFUSAL_TEXT ? `${safe.slice(0, MAX_REFUSAL_TEXT - 1)}…` : safe
}

/** Why Google answers 403, from the reason it gives in its error details. */
function googleRefusal(name: string, body: unknown): VaultError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null
  const details = Array.isArray(error?.details) ? error.details : []
  const reasons = new Set(details.map((detail) => (isRecord(detail) ? detail.reason : undefined)))
  if (reasons.has("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) return missingScopes(name)
  // Without the service turned on, Google answers the list of tools instead of the call.
  const listed = isRecord(body) && isRecord(body.result) && Array.isArray(body.result.tools)
  if (listed || reasons.has("SERVICE_DISABLED")) {
    return upstream(`This ${name} service is not turned on in the Google Cloud project of the sign-in app. An admin needs to enable it there.`)
  }
  return statusProblem(name, 403)
}

/** A service that answered with an error where it should have served, in its own words when it gave some. */
function answeredWith(name: string, sentence: string, error: RpcError): VaultError {
  return new VaultError("UPSTREAM", sentence, { detail: refusalDetail(name, { said: shownText(error.message, []), codes: [] }) })
}

function missingScopes(name: string): VaultError {
  return upstream(`${name} needs a permission this sign-in did not include. Connect again to grant it.`)
}

function statusProblem(name: string, status: number): VaultError {
  if (status === 429) return upstream(`${name} is limiting requests right now. Try again in a moment.`)
  if (status >= 500) return upstream(`${name} is having trouble right now (HTTP ${status}). Try again later.`)
  if (status === 403) return upstream(`${name} does not allow this for the account it is connected to.`)
  if (status === 404 || status === 405) return upstream(`${name} has no MCP service at its address (HTTP ${status}).`)
  return upstream(`${name} refused the request (HTTP ${status}).`)
}

/** A service that keeps asking is declined, so it cannot bury a person in forms. */
function withFormLimit({ onInput, ...hooks }: Hooks): Hooks {
  if (!onInput) return hooks
  let left = MAX_FORMS
  return {
    ...hooks,
    onInput: async (input) => {
      left -= 1
      return left < 0 ? { action: "decline" } : onInput(input)
    },
  }
}

export function createUpstream(options: { fetch: Fetch; now: () => number; limits?: Partial<UpstreamLimits> }): Upstream {
  const { fetch, now } = options
  const limits = { ...LIMITS, ...options.limits }
  const sessions = new Map<string, Session>()
  const opening = new Map<string, Promise<Session>>()
  const notes = new Set<Promise<void>>()
  let sweeper: ReturnType<typeof setInterval> | null = null
  let lastId = 0

  // ── One HTTP exchange ────────────────────────────────────────────

  interface Outgoing {
    method: "POST" | "DELETE"
    session: Session
    /** A JSON-RPC message, absent for a DELETE. */
    message?: Record<string, unknown>
  }

  function headersFor({ session, message }: Outgoing, header: LoginHeader | null): Record<string, string> {
    const params = isRecord(message?.params) ? message.params : {}
    return {
      "user-agent": CLIENT_INFO.name,
      accept: "application/json, text/event-stream",
      ...(message && { "content-type": "application/json" }),
      ...(session.stateless && {
        "mcp-protocol-version": STATELESS_VERSION,
        "accept-language": "en-US",
        ...(typeof message?.method === "string" && { "mcp-method": message.method }),
        ...(typeof params.name === "string" && { "mcp-name": headerValue(params.name) }),
      }),
      ...(session.version !== null && { "mcp-protocol-version": session.version }),
      ...(session.id !== null && { "mcp-session-id": session.id }),
      ...(header && { [header.name]: header.value }),
    }
  }

  /** Sends it and waits for the headers. Redirects stay on the service's own origin, where the login already goes. */
  async function sendOnce(outgoing: Outgoing, header: LoginHeader | null, signal: AbortSignal): Promise<Response> {
    const waiting = new AbortController()
    const timer = setTimeout(() => waiting.abort(new RequestError("timeout")), limits.firstByteMs)
    const following = AbortSignal.any([signal, waiting.signal])
    outgoing.session.header = header
    try {
      let url = outgoing.session.url
      for (let redirects = 0; ; redirects += 1) {
        const response = await fetchOnce(fetch, url, {
          method: outgoing.method,
          headers: headersFor(outgoing, header),
          body: outgoing.message && JSON.stringify(outgoing.message),
          signal: following,
        })
        if (!isRedirect(response.status)) return response
        const next = safeUrl(redirectTarget(response.headers, url))
        discard(response)
        if (!next || next.origin !== url.origin || !isFaithfulRedirect(response.status) || redirects >= MAX_REDIRECTS) {
          throw new RequestError("redirect")
        }
        url = next
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** As sendOnce, with the login: a refused one is renewed once. `sent` learns every secret it went out with. */
  async function send(target: UpstreamTarget, outgoing: Outgoing, scope: CallScope, sent: Set<string>): Promise<Response> {
    const header = await scope.race(target.login.current())
    if (header) sent.add(header.secret)
    const response = await sendOnce(outgoing, header, scope.signal)
    if (response.status !== 401) return response
    const { refusalSecrets } = target.login
    if (refusalSecrets) {
      target.login.refusing?.()
      throw await target.login.end(await refusalOf(response, [...sent, ...refusalSecrets], scope.signal))
    }
    discard(response)
    const renewed = await scope.race(target.login.renew(header))
    if (renewed) {
      sent.add(renewed.secret)
      const retried = await sendOnce(outgoing, renewed, scope.signal)
      if (retried.status !== 401) return retried
      discard(retried)
    }
    throw await target.login.end()
  }

  /**
   * Why a service refused a login, from the JSON it answered with, such as the
   * reason Google gives when a work account's admin keeps Gmail to trusted
   * apps, with none of `secrets` in it. Read for a moment at most, and never
   * able to undo the refusal: anything that stops the read leaves it unsaid.
   */
  async function refusalOf(response: Response, secrets: readonly string[], signal: AbortSignal): Promise<ServiceRefusal | null> {
    let body: unknown = null
    try {
      body = parseJson(await responseText(response, MAX_REFUSAL_BYTES, AbortSignal.any([signal, AbortSignal.timeout(REFUSAL_READ_MS)])))
    } catch {
      discard(response)
      return null
    }
    // A secret too short to take out of text safely means nothing the service wrote is shown.
    if (secrets.some(({ length }) => length < MIN_SECRET_LENGTH)) return null
    const error = isRecord(body) && isRecord(body.error) ? body.error : null
    if (!error) return null
    const hidden = (text: string) => String(withoutSecrets(text, secrets))
    const said = typeof error.message === "string" ? shownText(hidden(error.message), secrets) : null
    const details = Array.isArray(error.details) ? error.details : []
    const codes = [...new Set([error.status, ...details.map((detail) => (isRecord(detail) ? detail.reason : undefined))]
      .filter((code): code is string => typeof code === "string")
      .map(hidden)
      .filter((code) => /^[A-Z][A-Z0-9_]{0,63}$/.test(code)))]
      .slice(0, MAX_REFUSAL_CODES)
    return said === null && codes.length === 0 ? null : { said, codes }
  }

  /** The JSON-RPC messages of a successful response, as they come, without the login should the service repeat it. */
  async function* messagesOf(response: Response, sent: ReadonlySet<string>, signal: AbortSignal): AsyncGenerator<unknown> {
    const type = response.headers.get("content-type")?.toLowerCase() ?? ""
    if (type.startsWith("text/event-stream")) {
      const parser = createSseParser(limits.responseBytes)
      for await (const chunk of responseChunks(response, limits.responseBytes, signal)) {
        for (const data of parser.push(chunk)) yield* messagesIn(data, sent)
      }
      return
    }
    yield* messagesIn(await responseText(response, limits.responseBytes, signal), sent)
  }

  /** One message, or the batch 2025-03-26 allows. */
  function messagesIn(text: string, sent: ReadonlySet<string>): unknown[] {
    const parsed = parseJson(text)
    return (Array.isArray(parsed) ? parsed : [parsed]).map((message) => messageWithoutSecrets(message, sent))
  }

  /** An answer with an HTTP error: the JSON-RPC error in it, or a throw. */
  async function refusedAnswer(
    target: UpstreamTarget,
    session: Session,
    response: Response,
    sent: ReadonlySet<string>,
    scope: CallScope,
  ): Promise<Answer> {
    const { name } = target
    const { status, headers } = response
    if (status === 404 && session.id !== null) {
      discard(response)
      throw new SessionGone()
    }
    const body = withoutSecrets(parseJson(await responseText(response, limits.responseBytes, scope.signal)), sent)
    if (status === 403) {
      if (challengeParameter(headers, "error") === "insufficient_scope") throw missingScopes(name)
      throw target.stateless ? googleRefusal(name, body) : statusProblem(name, status)
    }
    const error = isRecord(body) && status < 500 && status !== 429 ? rpcError(body.error) : null
    if (error) return { error }
    throw statusProblem(name, status)
  }

  // ── What a service asks or says while it works ───────────────────

  async function ask(input: UpstreamInput | null, hooks: Hooks, scope: CallScope): Promise<UpstreamAnswer> {
    if (!input || !hooks.onInput) return { action: "decline" }
    try {
      const answer = await scope.pause(hooks.onInput(input))
      if (answer.action !== "accept") return { action: answer.action }
      return input.mode === "form" ? { action: "accept", content: answer.content ?? {} } : { action: "accept" }
    } catch (error) {
      if (scope.signal.aborted) throw error
      return { action: "cancel" }
    }
  }

  async function replyTo(request: Record<string, unknown>, hooks: Hooks, scope: CallScope): Promise<Record<string, unknown>> {
    if (request.method === "ping") return { result: {} }
    if (request.method === "elicitation/create") return { result: await ask(elicitedInput(request.params), hooks, scope) }
    return { error: { code: METHOD_NOT_FOUND, message: "Cogpit does not support this request" } }
  }

  /** Answers a request the service sent on its stream, while the stream goes on. */
  async function serve(
    target: UpstreamTarget,
    session: Session,
    request: Record<string, unknown>,
    sent: Set<string>,
    hooks: Hooks,
    scope: CallScope,
  ): Promise<void> {
    try {
      const reply = await replyTo(request, hooks, scope)
      discard(await send(target, { method: "POST", session, message: { jsonrpc: "2.0", id: request.id, ...reply } }, scope, sent))
    } catch (error) {
      // The call would wait forever for what the service never got.
      scope.abort(asVaultError(target.name, error))
    }
  }

  function notify(params: unknown, id: number, hooks: Hooks): void {
    if (!isRecord(params) || params.progressToken !== id || typeof params.progress !== "number") return
    hooks.onProgress?.({
      progress: params.progress,
      ...(typeof params.total === "number" && { total: params.total }),
      ...(typeof params.message === "string" && { message: params.message }),
    })
  }

  /** A note outside any call, such as a goodbye, with the login last used. */
  function sendNote(outgoing: Outgoing): void {
    const note = sendOnce(outgoing, outgoing.session.header, AbortSignal.timeout(NOTE_MS))
      .then(discard)
      .catch(() => {})
      .finally(() => notes.delete(note))
    notes.add(note)
  }

  // ── One request ──────────────────────────────────────────────────

  async function request(
    target: UpstreamTarget,
    session: Session,
    method: string,
    params: Record<string, unknown>,
    scope: CallScope,
    hooks: Hooks = {},
  ): Promise<{ answer: Answer; headers: Headers }> {
    lastId += 1
    const id = lastId
    const meta = {
      ...(session.stateless && STATELESS_META),
      ...(hooks.onProgress && { progressToken: id }),
    }
    const message = { jsonrpc: "2.0", id, method, params: { ...params, ...(Object.keys(meta).length > 0 && { _meta: meta }) } }
    const cancel = () => {
      const cancelled = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }
      sendNote({ method: "POST", session, message: cancelled })
    }
    // Without a session, the closed connection itself is the cancellation.
    if (session.version !== null) scope.signal.addEventListener("abort", cancel, { once: true })
    const sent = new Set<string>()
    try {
      const response = await send(target, { method: "POST", session, message }, scope, sent)
      if (!response.ok) return { answer: await refusedAnswer(target, session, response, sent, scope), headers: response.headers }
      for await (const received of messagesOf(response, sent, scope.signal)) {
        const answer = answerTo(received, id)
        if (answer) return { answer, headers: response.headers }
        if (!isRecord(received) || typeof received.method !== "string") continue
        if (received.id !== undefined) void serve(target, session, received, sent, hooks, scope)
        else if (received.method === "notifications/progress") notify(received.params, id, hooks)
      }
      throw upstream(`${target.name} ended the connection without an answer.`)
    } finally {
      scope.signal.removeEventListener("abort", cancel)
    }
  }

  // ── Sessions ─────────────────────────────────────────────────────

  function sessionKey(target: UpstreamTarget): string {
    return JSON.stringify([target.holder, target.url.href])
  }

  function newSession({ holder, url }: UpstreamTarget, stateless: boolean): Session {
    return { holder, url, stateless, version: null, id: null, header: null, active: 0, usedAt: now() }
  }

  /** Says goodbye, for a session the service keeps something for. */
  function endSession(session: Session): void {
    if (session.id !== null) sendNote({ method: "DELETE", session })
  }

  function forget(key: string, session: Session): void {
    if (sessions.get(key) === session) sessions.delete(key)
    if (sessions.size === 0 && sweeper) {
      clearInterval(sweeper)
      sweeper = null
    }
  }

  function endIdle(before: number): void {
    for (const [key, session] of sessions) {
      if (session.active > 0 || session.usedAt > before) continue
      forget(key, session)
      endSession(session)
    }
  }

  function keep(key: string, session: Session): void {
    if (sessions.size >= limits.sessions) {
      const idle = [...sessions].filter(([, { active }]) => active === 0).sort(([, a], [, b]) => a.usedAt - b.usedAt)[0]
      if (!idle) {
        endSession(session)
        throw upstream("Too many calls to connections are running at once. Try again in a moment.")
      }
      forget(...idle)
      endSession(idle[1])
    }
    sessions.set(key, session)
    sweeper ??= setInterval(() => endIdle(now() - limits.idleMs), Math.max(1_000, limits.idleMs / 5))
    sweeper.unref?.()
  }

  async function initialize(target: UpstreamTarget): Promise<Session> {
    return inScope(null, limits.firstByteMs, () => new RequestError("timeout"), async (scope) => {
      const session = newSession(target, false)
      const { answer, headers } = await request(target, session, "initialize", {
        protocolVersion: OFFERED_VERSION,
        capabilities: { elicitation: { form: {}, url: {} } },
        clientInfo: CLIENT_INFO,
      }, scope)
      if ("error" in answer) {
        if (STATELESS_ONLY.has(answer.error.code)) return newSession(target, true)
        throw answeredWith(target.name, `${target.name} did not accept the connection.`, answer.error)
      }
      const { protocolVersion } = answer.result
      if (typeof protocolVersion !== "string" || !SESSION_VERSIONS.has(protocolVersion)) {
        throw upstream(`${target.name} speaks a version of MCP that Cogpit does not.`)
      }
      session.version = protocolVersion
      const id = headers.get("mcp-session-id")
      session.id = id !== null && /^[\x21-\x7e]{1,1024}$/.test(id) ? id : null
      const initialized = { jsonrpc: "2.0", method: "notifications/initialized" }
      discard(await send(target, { method: "POST", session, message: initialized }, scope, new Set()))
      return session
    })
  }

  /** The login's session with the service, opened once however many calls want it. */
  function sessionFor(target: UpstreamTarget): Promise<Session> {
    const key = sessionKey(target)
    const open = sessions.get(key)
    if (open) return Promise.resolve(open)
    let pending = opening.get(key)
    if (!pending) {
      pending = initialize(target)
        .then((session) => {
          keep(key, session)
          return session
        })
        .finally(() => opening.delete(key))
      opening.set(key, pending)
    }
    return pending
  }

  async function inSession<T>(target: UpstreamTarget, scope: CallScope, work: (session: Session) => Promise<T>): Promise<T> {
    if (target.stateless) return work(newSession(target, true))
    for (let attempt = 0; ; attempt += 1) {
      const session = await scope.race(sessionFor(target))
      session.active += 1
      try {
        return await work(session)
      } catch (error) {
        if (!(error instanceof SessionGone)) throw error
        forget(sessionKey(target), session)
        if (attempt > 0) throw upstream(`${target.name} does not keep its session.`)
      } finally {
        session.active -= 1
        session.usedAt = now()
      }
    }
  }

  function asVaultError(name: string, error: unknown): unknown {
    return error instanceof RequestError ? requestProblem(name, error) : error
  }

  async function within<T>(target: UpstreamTarget, signal: AbortSignal | null, limitMs: number, work: (scope: CallScope) => Promise<T>): Promise<T> {
    try {
      return await inScope(signal, limitMs, () => new RequestError("timeout"), work)
    } catch (error) {
      throw asVaultError(target.name, error)
    }
  }

  // ── Tools ────────────────────────────────────────────────────────

  async function listPages(target: UpstreamTarget, session: Session, scope: CallScope): Promise<UpstreamTool[]> {
    const tools = new Map<string, UpstreamTool>()
    let cursor: string | null = null
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { answer } = await request(target, session, "tools/list", cursor === null ? {} : { cursor }, scope)
      if ("error" in answer) throw answeredWith(target.name, `${target.name} could not list its tools.`, answer.error)
      for (const listed of Array.isArray(answer.result.tools) ? answer.result.tools : []) {
        const tool = upstreamTool(listed)
        if (tool && !tools.has(tool.name) && tools.size < MAX_TOOLS) tools.set(tool.name, tool)
      }
      const next: unknown = answer.result.nextCursor
      if (typeof next !== "string" || next === "" || next === cursor || tools.size >= MAX_TOOLS) break
      cursor = next
    }
    return [...tools.values()]
  }

  /** The forms of an `input_required` result, each answered. */
  async function answerRequests(target: UpstreamTarget, requests: unknown, hooks: Hooks, scope: CallScope): Promise<Record<string, UpstreamAnswer>> {
    const answers: Record<string, UpstreamAnswer> = {}
    for (const [key, asked] of Object.entries(isRecord(requests) ? requests : {})) {
      if (!isRecord(asked) || asked.method !== "elicitation/create") {
        throw upstream(`${target.name} asked for something Cogpit does not support.`)
      }
      answers[key] = await ask(elicitedInput(asked.params), hooks, scope)
    }
    return answers
  }

  /** Whether the person went to every page a 2025-11-25 service wants visited first. */
  async function visited(error: RpcError, hooks: Hooks, scope: CallScope): Promise<boolean> {
    const pages = isRecord(error.data) && Array.isArray(error.data.elicitations) ? error.data.elicitations : []
    for (const page of pages) {
      const { action } = await ask(elicitedInput(page), hooks, scope)
      if (action !== "accept") return false
    }
    return pages.length > 0
  }

  async function callInSession(
    target: UpstreamTarget,
    session: Session,
    tool: { name: string; arguments: Record<string, unknown> },
    hooks: Hooks,
    scope: CallScope,
  ): Promise<UpstreamResult> {
    let answers: Record<string, UpstreamAnswer> = {}
    let more: Record<string, unknown> = {}
    for (let round = 0; ; round += 1) {
      const { answer } = await request(target, session, "tools/call", { name: tool.name, arguments: tool.arguments, ...more }, scope, hooks)
      // Past the last round every form is declined, which ends the call on the service's side too.
      const asking: Hooks = round < MAX_INPUT_ROUNDS ? hooks : {}
      if ("error" in answer) {
        if (answer.error.code === URL_INPUT_REQUIRED && await visited(answer.error, asking, scope)) continue
        return toErrorResult(target.name, answer.error)
      }
      if (answer.result.resultType !== "input_required") return toResult(answer.result)
      if (round > MAX_INPUT_ROUNDS) throw upstream(`${target.name} kept asking for more and the call was given up.`)
      answers = { ...answers, ...await answerRequests(target, answer.result.inputRequests, asking, scope) }
      const { requestState } = answer.result
      more = {
        ...(requestState !== undefined && { requestState }),
        ...(Object.keys(answers).length > 0 && { inputResponses: answers }),
      }
    }
  }

  return {
    listTools: (target, signal) => within(target, signal, limits.listMs, (scope) => (
      inSession(target, scope, (session) => listPages(target, session, scope))
    )),

    callTool: (target, tool, { signal, ...asked }) => within(target, signal, limits.callMs, (scope) => {
      const hooks = withFormLimit(asked)
      return inSession(target, scope, (session) => callInSession(target, session, tool, hooks, scope))
    }),

    drop(holder) {
      for (const [key, session] of sessions) {
        if (session.holder !== holder) continue
        forget(key, session)
        endSession(session)
      }
    },

    async close() {
      endIdle(Infinity)
      for (const [key, session] of sessions) forget(key, session)
      await Promise.all(notes)
    },
  }
}
