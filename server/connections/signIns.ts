import { randomBytes } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type { Connector } from "../../shared/contracts/connections"
import { requestOrigin } from "../security"
import { connectionsDirectory } from "./directory"

/**
 * Links that start one person's sign-in from a card, for a browser that may not
 * be signed in to Cogpit: the desktop app opens them in the system's. A link
 * only ever attaches an account to the person it was made for, and the callback
 * asks who that is before it does.
 */

const LINK_TTL_MS = 30 * 60_000
const MAX_LINKS = 1_000
const START_PATH = "/api/connections/start"

interface StartLink {
  connectorId: string
  userId: string
  expiresAt: number
}

const links = new Map<string, StartLink>()

interface Attempt {
  connectorId: string
  /** Who started it: the person it is for, or the admin who signs in a shared login. */
  userId: string
  expiresAt: number
  /** A callback is finishing it: a second one, from a reloaded page, may not. */
  claimed?: true
}

/** Sign-ins under way, by the `state` their provider sends back. */
const attempts = new Map<string, Attempt>()

export function recordAttempt(state: string, attempt: Attempt): void {
  const now = Date.now()
  for (const [known, { expiresAt }] of attempts) if (expiresAt <= now) attempts.delete(known)
  while (attempts.size >= MAX_LINKS) attempts.delete(attempts.keys().next().value!)
  attempts.set(state, { ...attempt })
}

/** Null for one that ran out, was cancelled, or is not from this server's run. */
export function attemptOf(state: string): Omit<Attempt, "expiresAt"> | null {
  const attempt = attempts.get(state)
  if (!attempt || attempt.expiresAt <= Date.now()) return null
  return { connectorId: attempt.connectorId, userId: attempt.userId }
}

/** False when another callback is at it already. */
export function claimAttempt(state: string): boolean {
  const attempt = attempts.get(state)
  if (!attempt || attempt.claimed) return false
  attempt.claimed = true
  return true
}

export function endAttempt(state: string): void {
  attempts.delete(state)
}

/** The person gave up: a provider's page still open for it can no longer finish. */
export function cancelAttempts(connectorId: string, userId: string): void {
  for (const [state, attempt] of attempts) if (attempt.connectorId === connectorId && attempt.userId === userId) attempts.delete(state)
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
 * Where a person connects: straight to the service, or the Connections view for
 * one that takes a key. Without a public address the link is relative, which
 * opens it at the address the person reached Cogpit at, where that may take a
 * sign-in back.
 */
export function startLinkFor(connector: Connector, userId: string): string {
  const origin = publicOrigin() ?? ""
  if (connector.auth.type !== "oauth" || (origin === "" && !connectionsDirectory().callback.fromBrowser)) return `${origin}/#connections`
  const now = Date.now()
  forgetExpired(now)
  const token = randomBytes(24).toString("base64url")
  links.set(token, { connectorId: connector.id, userId, expiresAt: now + LINK_TTL_MS })
  return `${origin}${START_PATH}/${token}`
}

export function startLink(token: string): Omit<StartLink, "expiresAt"> | null {
  const link = links.get(token)
  if (!link || link.expiresAt <= Date.now()) return null
  return { connectorId: link.connectorId, userId: link.userId }
}

export function __resetStartLinksForTest(): void {
  links.clear()
  attempts.clear()
}
