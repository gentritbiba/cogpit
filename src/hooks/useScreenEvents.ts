import { useEffect, useState } from "react"
import { usePageShown } from "@/hooks/usePageShown"
import { isScreenHostState, screenEventsUrl } from "@/lib/screenApi"
import { StreamHeartbeat } from "@/lib/streamHeartbeat"
import type { ScreenHostState } from "../../shared/screen/types"

/** A machine that lacks the stream, or could not be reached, is asked again this often. */
export const SCREEN_EVENTS_RETRY_MS = 60_000
/** How long the question of why the stream ended may take before the answer counts as "unreachable". */
export const SCREEN_EVENTS_PROBE_MS = 10_000

/**
 * An EventSource does not say why it gave up, so ask once in plain HTTP. A
 * caller the machine refuses (401, or 403 for anyone without host-wide access)
 * would be refused again; it is not asked again.
 */
async function refusesUs(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, { signal })
    return response.status === 401 || response.status === 403
  } catch {
    return false
  }
}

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
    let live = true
    let probe: AbortController | null = null
    const heartbeat = new StreamHeartbeat(() => {
      source?.close()
      connect()
    })

    function connect(): void {
      const current = new EventSource(screenEventsUrl(deviceId))
      source = current
      heartbeat.follow(current)
      current.onmessage = (event: MessageEvent) => {
        const next = parseState(event.data)
        if (next) setState(next)
      }
      current.onerror = () => {
        // While CONNECTING the browser retries on its own; CLOSED means it gave up.
        if (current.readyState !== EventSource.CLOSED) return
        current.close()
        heartbeat.stop()
        setState(null)
        const controller = new AbortController()
        probe = controller
        const deadline = setTimeout(() => controller.abort(), SCREEN_EVENTS_PROBE_MS)
        void refusesUs(current.url, controller.signal).then((refused) => {
          clearTimeout(deadline)
          // A stream that was allowed is still open; only its headers were wanted.
          controller.abort()
          if (live && !refused) timer = setTimeout(connect, SCREEN_EVENTS_RETRY_MS)
        })
      }
    }

    connect()
    return () => {
      live = false
      heartbeat.stop()
      probe?.abort()
      if (timer) clearTimeout(timer)
      source?.close()
    }
  }, [deviceId, enabled, pageShown])

  return state
}
