import type { IncomingMessage, ServerResponse } from "node:http"

import type { ScreenHostState, ScreenStateEvent } from "../../shared/screen/types"
import { onScreenState, screenHostState } from "./state"

export const SCREEN_EVENTS_HEARTBEAT_MS = 25_000

function frame(state: ScreenHostState): string {
  const event: ScreenStateEvent = { type: "state", state }
  return `data: ${JSON.stringify(event)}\n\n`
}

/**
 * `GET /api/screen/events`: unnamed server-sent events carrying the host
 * state, the first on connect and one on every change; heartbeats are comments.
 */
export function streamScreenEvents(req: IncomingMessage, res: ServerResponse): void {
  if (req.destroyed || res.destroyed || res.writableEnded) return
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  })
  // The hub proxy gives up on a device that sends nothing for 7 s.
  res.flushHeaders()
  res.write(frame(screenHostState()))
  const unsubscribe = onScreenState((state) => res.write(frame(state)))
  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), SCREEN_EVENTS_HEARTBEAT_MS)
  heartbeat.unref?.()
  res.once("close", () => {
    unsubscribe()
    clearInterval(heartbeat)
  })
}
