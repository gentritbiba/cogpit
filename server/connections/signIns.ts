import { randomBytes, timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { CARD_CALLBACK_HOST, CONNECTION_START_PATH, type Connector } from "../../shared/contracts/connections"
import { listenerSet } from "../lib/listenerSet"
import { serverPort } from "../lib/portFile"
import { requestOrigin } from "../security"
import { connectionsDirectory } from "./directory"
import { connectionsOpen, currentVault, signInServiceFor } from "./service"

/**
 * Links that start one person's sign-in from a card, for a browser that may not
 * be signed in to Cogpit: the desktop app opens them in the system's. A link
 * only ever attaches an account to the person it was made for, and the callback
 * asks who that is before it does.
 */

const LINK_TTL_MS = 30 * 60_000
const MAX_LINKS = 1_000

interface StartLink {
  connectorId: string
  userId: string
  /**
   * Fixed as the link is made: the browser that follows it may be anyone's, and
   * must not choose where the sign-in goes. Null for one through the sign-in service.
   */
  redirectUri: string | null
  expiresAt: number
  /** What the browser shown the confirmation for it must post back, once. */
  confirmation?: string
}

const links = new Map<string, StartLink>()

/**
 * How a sign-in through the sign-in service proves its person reached this
 * server: their browser, on this computer, brings a handle back here
 * (`return`), or they type the code Google's page showed into Cogpit (`code`).
 */
export type Handoff = "return" | "code"

interface Attempt {
  connectorId: string
  /** Who started it: the person it is for, or the admin who signs in a shared login. */
  userId: string
  expiresAt: number
  /** Set for one through the sign-in service, which only this server's claim finishes: never a page brought back here. */
  handoff: Handoff | null
  /** The card link it was started from: its failure is that card's. */
  link: string | null
  /** Where its person goes to sign in. */
  url: string
  /** A callback is finishing it: a second one, from a reloaded page, may not. */
  claimed?: true
  /** It connected, as this account if the service said: kept until it would have run out, so whoever waits on it learns so. */
  connected?: { account: string | null }
  /** Why it did not connect, kept until it runs out for whoever waits on it. */
  failed?: string
  /** Google answered: the service waits for the proof. */
  answered?: true
  /** What the claim presents: the handle, or the code its person typed. */
  proof: string | null
  /** It waits for its person's code, or the last one they typed was wrong. */
  code: "needed" | "wrong" | null
  /** Aborted as it ends, and with it whatever finishes it. */
  controller: AbortController
  /** Told whenever any of it changes. */
  watchers: Set<() => void>
}

/** Sign-ins under way, by the `state` their provider sends back. */
const attempts = new Map<string, Attempt>()

/** A sign-in that ended without a connection, for whoever waits on it. */
export interface SignInFailure {
  connectorId: string
  userId: string
  /** The card link it was started from; null for one started anywhere else. */
  link: string | null
  message: string
}

const failures = listenerSet<SignInFailure>((error) => {
  console.error("[connections] A sign-in failure listener failed:", error)
})

export function onSignInFailed(listener: (failure: SignInFailure) => void): () => void {
  return failures.add(listener)
}

function changed(attempt: Attempt): void {
  for (const watcher of [...attempt.watchers]) watcher()
}

/** The vault holds an attempt's ticket until it ends: one that ended here counts against no limit there. */
function release(state: string): void {
  if (connectionsOpen()) void currentVault().cancelSignIn(state)
}

function drop(state: string): void {
  const attempt = attempts.get(state)
  attempts.delete(state)
  release(state)
  if (!attempt) return
  attempt.controller.abort()
  changed(attempt)
}

/** Aborted once the attempt ends: finished, failed, cancelled, run out or pushed out by newer ones. */
export function recordAttempt(state: string, attempt: Pick<Attempt, "connectorId" | "userId" | "expiresAt" | "handoff" | "link" | "url">): AbortSignal {
  const now = Date.now()
  for (const [known, { expiresAt }] of attempts) if (expiresAt <= now) drop(known)
  while (attempts.size >= MAX_LINKS) drop(attempts.keys().next().value!)
  const controller = new AbortController()
  attempts.set(state, { ...attempt, proof: null, code: null, controller, watchers: new Set() })
  return controller.signal
}

function isLive(attempt: Attempt): boolean {
  return attempt.expiresAt > Date.now() && attempt.failed === undefined && !attempt.connected
}

/** Null for one that ran out, ended, was cancelled, or is not from this server's run. */
export function attemptOf(state: string): Pick<Attempt, "connectorId" | "userId" | "handoff" | "code"> | null {
  const attempt = attempts.get(state)
  if (!attempt || !isLive(attempt)) return null
  return { connectorId: attempt.connectorId, userId: attempt.userId, handoff: attempt.handoff, code: attempt.code }
}

/** How one attempt stands, for whoever started it. Null for one that is not theirs, or not known here (any more). */
export function outcomeOf(state: string, of: { connectorId: string; userId: string }): {
  connected: boolean
  /** Whose account it connected, when it did and the service said. */
  account: string | null
  failed: string | null
  code: Attempt["code"]
  live: boolean
} | null {
  const attempt = attempts.get(state)
  if (!attempt || attempt.connectorId !== of.connectorId || attempt.userId !== of.userId || attempt.expiresAt <= Date.now()) return null
  return {
    connected: attempt.connected !== undefined,
    account: attempt.connected?.account ?? null,
    failed: attempt.failed ?? null,
    code: isLive(attempt) ? attempt.code : null,
    live: isLive(attempt),
  }
}

/** Resolves once anything about the attempt changes, or after `ms`; rejects when `signal` aborts. */
export function untilChanged(state: string, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const attempt = attempts.get(state)
    const done = () => {
      clearTimeout(timer)
      attempt?.watchers.delete(done)
      signal.removeEventListener("abort", aborted)
      resolve()
    }
    const aborted = () => {
      done()
      reject(signal.reason)
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    attempt?.watchers.add(done)
    if (signal.aborted) aborted()
    else signal.addEventListener("abort", aborted, { once: true })
  })
}

/** Where the person goes to sign in, while the attempt is live. */
export function signInUrlOf(state: string): string | null {
  return attemptOf(state) === null ? null : attempts.get(state)!.url
}

/** The proof to claim with, once the person's browser or typing brought it. */
export function proofOf(state: string): string | null {
  return attempts.get(state)?.proof ?? null
}

/** The handle a browser brought back, or the code a person typed. False when the attempt is over or not of that kind. */
export function giveProof(state: string, proof: string, handoff: Handoff): boolean {
  const attempt = attempts.get(state)
  if (!attempt || attempt.handoff !== handoff || !isLive(attempt)) return false
  attempt.proof = proof
  attempt.code = null
  changed(attempt)
  return true
}

/** Google answered: the service waits for the proof, which a sign-in whose person types the code now asks them for. */
export function markAnswered(state: string): void {
  const attempt = attempts.get(state)
  if (!attempt) return
  attempt.answered = true
  if (attempt.handoff !== "code" || attempt.proof !== null || attempt.code !== null) return
  attempt.code = "needed"
  changed(attempt)
}

/** The code `tried` was not the sign-in's: asked for again, unless a newer one came meanwhile. */
export function wrongCode(state: string, tried: string): void {
  const attempt = attempts.get(state)
  if (!attempt || attempt.proof !== tried) return
  attempt.proof = null
  attempt.code = "wrong"
  changed(attempt)
}

/** A card link's sign-ins that reached Google, but whose browser never brought the handle back: one with a code goes on where those did not. */
export function stalledReturns(token: string): string[] {
  return [...attempts].flatMap(([state, attempt]) => (
    attempt.link === token && isLive(attempt) && attempt.handoff === "return" && attempt.answered === true && attempt.proof === null ? [state] : []
  ))
}

/** Whether `state` is a live sign-in a card link started. */
export function isLinkAttempt(state: string, token: string): boolean {
  const attempt = attempts.get(state)
  return attempt !== undefined && attempt.link === token && isLive(attempt)
}

/** False when another callback is at it already. */
export function claimAttempt(state: string): boolean {
  const attempt = attempts.get(state)
  if (!attempt || attempt.claimed) return false
  attempt.claimed = true
  return true
}

/** Spent without an outcome to keep, as a callback that broke off: it goes. One that connected or failed stays for whoever waits on it. */
export function endAttempt(state: string): void {
  const attempt = attempts.get(state)
  if (attempt && isLive(attempt)) drop(state)
}

/** It connected: spent, and kept until it would have run out for whoever waits on it. */
export function succeedAttempt(state: string, account: string | null): void {
  const attempt = attempts.get(state)
  if (!attempt || !isLive(attempt)) return
  attempt.connected = { account }
  release(state)
  attempt.controller.abort()
  changed(attempt)
}

/**
 * It ends without a connection: `message` says why to whoever started it, until
 * it would have run out, and to whoever waits on it now, an agent included.
 * `detail`, a service's own words, goes to the person only.
 */
export function failAttempt(state: string, message: string, detail: string | null = null): void {
  const attempt = attempts.get(state)
  if (!attempt || !isLive(attempt)) return
  attempt.failed = detail === null ? message : `${message} ${detail}`
  release(state)
  attempt.controller.abort()
  changed(attempt)
  failures.emit({ connectorId: attempt.connectorId, userId: attempt.userId, link: attempt.link, message })
}

/** A card's sign-in that could not even start: the card's wait ends with why. */
export function failLink(connectorId: string, userId: string, link: string, message: string): void {
  failures.emit({ connectorId, userId, link, message })
}

/** A card link `token` of the person and connector, which a sign-in started elsewhere answers for; null for any other. */
export function cardLinkFor(token: unknown, connectorId: string, userId: string): string | null {
  if (typeof token !== "string") return null
  const link = links.get(token)
  return link && link.expiresAt > Date.now() && link.connectorId === connectorId && link.userId === userId ? token : null
}

const CLAIM_EVERY_MS = 2_000
/** Once a sign-in has been open this long, its person is no longer mid-click: the service is asked less often. */
const CLAIM_SLOWER_AFTER_MS = 2 * 60_000
const CLAIM_SLOWER_EVERY_MS = 5_000
const CLAIM_MAX_WAIT_MS = 60_000

/**
 * How long to wait before asking the sign-in service again, `busy` times in a
 * row asked to slow down, the last time to wait `retryAfterMs` at least.
 */
export function claimWait(elapsedMs: number, busy: number, retryAfterMs: number | null = null): number {
  const base = elapsedMs < CLAIM_SLOWER_AFTER_MS ? CLAIM_EVERY_MS : CLAIM_SLOWER_EVERY_MS
  return Math.max(Math.min(base * 2 ** busy, CLAIM_MAX_WAIT_MS), retryAfterMs ?? 0)
}


/**
 * The person gave up on one sign-in of theirs, `of`'s. One under way ends:
 * whatever its page still brings, a late handle included, finishes nothing,
 * since the vault's last check before keeping a login asks `attemptOf`. One
 * that already connected or failed stays as it ended.
 */
export function cancelAttempt(state: string, of: { connectorId: string; userId: string }): void {
  const attempt = attempts.get(state)
  if (attempt && attempt.connectorId === of.connectorId && attempt.userId === of.userId && isLive(attempt)) drop(state)
}

/** The person gave up on every sign-in to the connector, as a client that names none says: as `cancelAttempt`, for each. */
export function cancelAttempts(connectorId: string, userId: string): void {
  for (const [state, attempt] of attempts) if (attempt.connectorId === connectorId && attempt.userId === userId && isLive(attempt)) drop(state)
  for (const [token, link] of links) if (link.connectorId === connectorId && link.userId === userId) links.delete(token)
}

/** The address people reach this server on; null when the operator set none. */
export function publicOrigin(): string | null {
  const configured = process.env.COGPIT_PUBLIC_URL?.trim()
  if (!configured) return null
  try {
    const url = new URL(configured)
    return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1" ? url.origin + url.pathname.replace(/\/+$/, "") : null
  } catch {
    return null
  }
}

/**
 * Where providers send the browser back to: below the server's public
 * address, or the address `req`'s browser reached it at where the edition
 * allows that. Null when there is neither.
 */
export function callbackUrl(req: IncomingMessage | null): string | null {
  const { callback } = connectionsDirectory()
  const origin = publicOrigin() ?? (callback.fromBrowser && req ? requestOrigin(req) : null)
  return origin === null ? null : `${origin}${callback.path}`
}

function forgetExpired(now: number): void {
  for (const [token, link] of links) if (link.expiresAt <= now) links.delete(token)
  while (links.size >= MAX_LINKS) links.delete(links.keys().next().value!)
}

/**
 * Where a sign-in started from a card's link comes back to: the public
 * address, or where the edition takes sign-ins back at the address a browser
 * reached, this computer's own, which the desktop app's system browser reaches.
 */
function linkCallbackUrl(): string | null {
  const { callback } = connectionsDirectory()
  const port = serverPort()
  const origin = publicOrigin() ?? (callback.fromBrowser && port !== null ? `http://${CARD_CALLBACK_HOST}:${port}` : null)
  return origin === null ? null : `${origin}${callback.path}`
}

/**
 * Where a person connects: straight to the service, or the Connections view for
 * one that takes a key. Without a public address the link is relative, which
 * opens it at the address the person reached Cogpit at; the sign-in it starts
 * comes back to `linkCallbackUrl`, fixed now, unless it goes through the
 * sign-in service, which needs no address of this server's.
 */
export function startLinkFor(connector: Connector, userId: string): { url: string; token: string | null } {
  const origin = publicOrigin() ?? ""
  const redirectUri = linkCallbackUrl()
  if (connector.auth.type !== "oauth" || (redirectUri === null && signInServiceFor(connector) === null)) return { url: `${origin}/#connections`, token: null }
  const now = Date.now()
  forgetExpired(now)
  const token = randomBytes(24).toString("base64url")
  links.set(token, { connectorId: connector.id, userId, redirectUri, expiresAt: now + LINK_TTL_MS })
  return { url: `${origin}${CONNECTION_START_PATH}/${token}`, token }
}

export function startLink(token: string): Omit<StartLink, "expiresAt" | "confirmation"> | null {
  const link = links.get(token)
  if (!link || link.expiresAt <= Date.now()) return null
  return { connectorId: link.connectorId, userId: link.userId, redirectUri: link.redirectUri }
}

/** A new confirmation for a link, in place of any shown before. */
export function confirmationFor(token: string): string {
  const confirmation = randomBytes(24).toString("base64url")
  const link = links.get(token)
  if (link) link.confirmation = confirmation
  return confirmation
}

/** Whether `confirmation` is the link's, which it then no longer is. */
export function takeConfirmation(token: string, confirmation: string): boolean {
  const expected = links.get(token)?.confirmation
  if (expected === undefined) return false
  const given = Buffer.from(confirmation)
  if (given.length !== expected.length || !timingSafeEqual(given, Buffer.from(expected))) return false
  delete links.get(token)!.confirmation
  return true
}

export function __resetStartLinksForTest(): void {
  links.clear()
  for (const state of [...attempts.keys()]) drop(state)
}
