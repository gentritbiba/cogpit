import type { IncomingMessage } from "node:http"

import { SCREEN_ACTOR_HEADER } from "../../shared/screen/types"

/** Who acts on the screen, for labels only; never used to decide access. */
export interface ScreenActor {
  sessionId?: string
  /** The session's title where the caller knows it. */
  name?: string
  /** The device the actor came from, when it came through the hub. */
  device?: string
}

/** The longest actor header a device reads; a longer one names nobody. */
export const MAX_ACTOR_HEADER = 1024
/** The longest session id a device reads. */
const MAX_ACTOR_FIELD = 200
const MAX_LABEL = 80

/**
 * Text from any caller, another machine's included, made fit to show: one
 * line, no control or text-direction characters, at most 80 characters.
 * Anything else, or nothing left, is no label.
 */
export function cleanActorLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const chars = [...value
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/\s+/g, " ")
    .trim()]
  if (chars.length === 0) return undefined
  return chars.length > MAX_LABEL ? `${chars.slice(0, MAX_LABEL - 1).join("").trimEnd()}…` : chars.join("")
}

/** JSON a header can carry: anything outside ASCII escaped. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

/**
 * Room for the device label. It keys the agent's presence on the device, so
 * it must come out the same whatever the title.
 */
const DEVICE_BUDGET = 400

/**
 * The header as a device reads it: ASCII, the labels cleaned as the device
 * will show them, the device label within its own budget, and the title
 * shortened only as far as the whole must fit `MAX_ACTOR_HEADER`.
 */
export function screenActorHeader(actor: ScreenActor): string {
  const device = [...(cleanActorLabel(actor.device) ?? "")]
  let deviceCost = device.reduce((sum, char) => sum + escapedLength(char), 0)
  while (deviceCost > DEVICE_BUDGET) deviceCost -= escapedLength(device.pop()!)
  const name = [...(cleanActorLabel(actor.name) ?? "")]
  for (;;) {
    const value = asciiJson({
      ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
      ...(device.length > 0 ? { device: device.join("") } : {}),
      ...(name.length > 0 ? { name: name.join("") } : {}),
    })
    if (value.length <= MAX_ACTOR_HEADER || name.length === 0) return value
    name.pop()
  }
}

function escapedLength(char: string): number {
  return asciiJson(char).length - 2
}

export function screenActorFrom(req: IncomingMessage): ScreenActor {
  const raw = req.headers[SCREEN_ACTOR_HEADER]
  if (typeof raw !== "string" || raw.length > MAX_ACTOR_HEADER) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const sessionId = parsed?.sessionId
    const id = typeof sessionId === "string" && sessionId && sessionId.length <= MAX_ACTOR_FIELD ? sessionId : undefined
    const device = cleanActorLabel(parsed?.device)
    const name = cleanActorLabel(parsed?.name)
    return { ...(id ? { sessionId: id } : {}), ...(device ? { device } : {}), ...(name ? { name } : {}) }
  } catch {
    return {}
  }
}
