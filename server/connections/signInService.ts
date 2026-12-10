import type { SignInServiceSetting } from "../../shared/contracts/connections"
import { chosenSignInService } from "./store"

/**
 * Where Google and Slack sign-ins go while nobody here has set up an app of
 * their own there: Cogpit's sign-in service, or a deployment of the same Worker
 * (packages/auth-relay) that an operator names with COGPIT_SIGNIN_SERVICE_URL,
 * or an admin under Connections → Manage → Sign-in apps.
 */

export const COGPIT_SIGN_IN_SERVICE = "https://auth.cogpit.dev"

/** Said while COGPIT_SIGNIN_SERVICE_URL names no service and no admin chose one: Cogpit's own is never put in its place. */
export const SERVICE_ADDRESS_PROBLEM = "COGPIT_SIGNIN_SERVICE_URL is not a sign-in service's address. Fix it, or set up a sign-in app of your own"

/** A sign-in service's address: an https origin, or one on this computer. Null for anything else. */
export function readServiceUrl(value: string): string | null {
  const text = value.trim()
  if (!URL.canParse(text)) return null
  const url = new URL(text)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null
  return url.origin
}

/** Where it is until an admin chooses: the operator's, else Cogpit's own. Null when the operator named something that is not an address. */
export function defaultSignInService(): string | null {
  const configured = process.env.COGPIT_SIGNIN_SERVICE_URL?.trim()
  return configured ? readServiceUrl(configured) : COGPIT_SIGN_IN_SERVICE
}

export function signInServiceSetting(): SignInServiceSetting {
  const defaultUrl = defaultSignInService()
  return { url: chosenSignInService() ?? defaultUrl, defaultUrl, providers: ["google", "slack"] }
}
