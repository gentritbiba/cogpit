import type { IncomingMessage } from "node:http"

import { HUB_FORWARDED_HEADER } from "../../shared/contracts/hub"
import { getRequestPrincipal } from "../requestPrincipal"
import { isTrustedDirectLocalRequest } from "../security"
import { screenActorFrom, type ScreenActor } from "./actorHeader"

export const LOCAL_CALLER = "this computer"

/** Whoever a screen request or socket comes from, labelled even when it names nobody. */
export interface ScreenCaller extends ScreenActor {
  /** Where it came from: its device (or a hub that did not name one), the signed-in user, or this computer. */
  label: string
}

export function screenCallerFrom(req: IncomingMessage): ScreenCaller {
  const actor = screenActorFrom(req)
  if (actor.device) return { ...actor, label: actor.device }
  if (req.headers[HUB_FORWARDED_HEADER] !== undefined) return { ...actor, label: "a hub" }
  const principal = getRequestPrincipal(req)
  if (principal) return { ...actor, label: principal.username }
  return { ...actor, label: isTrustedDirectLocalRequest(req) ? LOCAL_CALLER : "a remote browser" }
}
