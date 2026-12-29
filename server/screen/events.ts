import { STREAM_HEARTBEAT_FRAME, STREAM_HEARTBEAT_MS } from "../../shared/contracts/streamHeartbeat"
import type { IncomingMessage, ServerResponse } from "node:http"

import type { ScreenHostState, ScreenStateEvent } from "../../shared/screen/types"
import { onScreenState, screenHostState } from "./state"

function frame(state: ScreenHostState): string {
  const event: ScreenStateEvent = { type: "state", state }
  return `data: ${JSON.stringify(event)}\n\n`
}

/**
 * `GET /api/screen/events`: unnamed server-sent events carrying the host
 * state, the first on connect and one on every change, among named heartbeats.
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
  res.write(STREAM_HEARTBEAT_FRAME)
  const heartbeat = setInterval(() => res.write(STREAM_HEARTBEAT_FRAME), STREAM_HEARTBEAT_MS)
  heartbeat.unref?.()
  res.once("close", () => {
    unsubscribe()
    clearInterval(heartbeat)
  })
}
