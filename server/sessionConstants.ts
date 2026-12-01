/**
 * Leaf module for the session pieces security.ts shares with the modules an
 * edition plugs into it (session persistence, the request principal). Those
 * must never import security.ts back — that would be an import cycle — so the
 * shared pieces live here and security.ts re-exports them.
 */

export const SESSION_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000
export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000
/** A browser sign-in made with "Remember me". */
export const REMEMBERED_SESSION_ABSOLUTE_TTL_MS = 90 * DAY_MS
export const REMEMBERED_SESSION_IDLE_TTL_MS = 30 * DAY_MS

export interface SessionLifetime {
  createdAt: number
  lastActivity: number
  remembered?: boolean
}

export function sessionAbsoluteTtlMs(remembered = false): number {
  return remembered ? REMEMBERED_SESSION_ABSOLUTE_TTL_MS : SESSION_ABSOLUTE_TTL_MS
}

export function isSessionExpired({ createdAt, lastActivity, remembered }: SessionLifetime, now: number): boolean {
  const idleTtl = remembered ? REMEMBERED_SESSION_IDLE_TTL_MS : SESSION_IDLE_TTL_MS
  return now - createdAt > sessionAbsoluteTtlMs(remembered) || now - lastActivity > idleTtl
}

/** The account a session token was issued to, where the edition signs in accounts. */
export interface SessionPrincipal {
  userId: string
  username: string
  /** Defined by the edition. */
  role: string
}
