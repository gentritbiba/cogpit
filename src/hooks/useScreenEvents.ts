import { useEffect, useState } from "react"
import { usePageShown } from "@/hooks/usePageShown"
import { isScreenHostState, screenEventsUrl } from "@/lib/screenApi"
import type { ScreenHostState } from "../../shared/screen/types"

/** A machine that refuses or lacks the stream is asked again this often. */
export const SCREEN_EVENTS_RETRY_MS = 60_000

function parseState(raw: unknown): ScreenHostState | null {
  if (typeof raw !== "string") return null
  try {
    const event = JSON.parse(raw) as { type?: unknown; state?: unknown }
    return event.type === "state" && isScreenHostState(event.state) ? event.state : null
  } catch {
    return null
  }
}

/**
 * Who may see and drive a machine's screen, and who does right now, pushed by
 * its `GET /api/screen/events`. Null until the first event, and for as long as
 * the machine refuses the stream (it is admin-only) or has none.
 */
export function useScreenEvents(deviceId: string, enabled = true): ScreenHostState | null {
  const [state, setState] = useState<ScreenHostState | null>(null)
  const pageShown = usePageShown()

  useEffect(() => {
    setState(null)
    if (!enabled || !pageShown || typeof EventSource === "undefined") return
    let source: EventSource | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    function connect(): void {
      const current = new EventSource(screenEventsUrl(deviceId))
      source = current
      current.onmessage = (event: MessageEvent) => {
        const next = parseState(event.data)
        if (next) setState(next)
      }
      current.onerror = () => {
        // While CONNECTING the browser retries on its own; CLOSED means it gave up.
        if (current.readyState !== EventSource.CLOSED) return
        current.close()
        setState(null)
        timer = setTimeout(connect, SCREEN_EVENTS_RETRY_MS)
      }
    }

    connect()
    return () => {
      if (timer) clearTimeout(timer)
      source?.close()
    }
  }, [deviceId, enabled, pageShown])

  return state
}
