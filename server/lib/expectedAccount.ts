import type { IncomingMessage } from "node:http"
import { EXPECTED_ACCOUNT_HEADER } from "../../shared/contracts/identity"
import { getRequestPrincipal } from "../requestPrincipal"
import { RouteError } from "./routeError"

export const ACCOUNT_CHANGED = new RouteError(
  409,
  "ACCOUNT_CHANGED",
  "This browser has signed in as someone else since, so nothing was sent. Reload and try again.",
)

/** The request names the account it was meant to come from, and the session it carries is another's. */
export function accountChanged(req: IncomingMessage): boolean {
  const expected = req.headers[EXPECTED_ACCOUNT_HEADER]
  return expected !== undefined && expected !== getRequestPrincipal(req)?.userId
}
