import { authFetch } from "./auth"
import { pinActiveDevice, type DevicePin } from "./device"

/** How long a message waits for the connection to come back before its draft is handed back. */
export const DELIVERY_PATIENCE_MS = 10 * 60_000
const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 10_000
const REACHABLE_EVENT = "cogpit-device-reachable"

interface DeliveryOptions {
  signal?: AbortSignal
  /** Called with true once the message is waiting for a connection, and with false when it stops waiting. */
  onWaiting?: (waiting: boolean) => void
  /** The machine and account it goes to and comes from; the active ones unless given. */
  pin?: DevicePin
}

/** The last command on its way to each session; later ones go after it, in the order they were sent. */
const lines = new Map<string, { deviceId: string; settled: Promise<unknown> }>()

/** Nothing reached the machine: a gateway in between answered for it, or the hub could not reach it. */
function isUnreachable(response: Response): boolean {
  if (response.ok || response.status < 502) return false
  return response.headers.get("X-Cogpit-Hub-Error") === "DEVICE_UNREACHABLE"
    || !response.headers.get("Content-Type")?.includes("json")
}

/** Resolves after `ms`, or sooner on one of the window's `events` or when `until` does; rejects when `signal` aborts. */
function pause(ms: number, { signal, events = [], until }: { signal?: AbortSignal; events?: string[]; until?: Promise<unknown> }): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => () => {
      clearTimeout(timer)
      for (const event of events) window.removeEventListener(event, wake)
      signal?.removeEventListener("abort", aborted)
      finish()
    }
    const wake = settle(resolve)
    const aborted = settle(() => reject(signal?.reason))
    const timer = setTimeout(wake, ms)
    for (const event of events) window.addEventListener(event, wake)
    signal?.addEventListener("abort", aborted)
    void until?.then(wake)
    if (signal?.aborted) aborted()
  })
}

/**
 * Delivers a command to the machine it was sent from, trying again until the
 * connection is back. Every attempt carries the same durable command id, so
 * one whose answer was lost is not delivered twice.
 */
export async function deliverCommand(url: string, body: Record<string, unknown>, { signal, onWaiting, pin = pinActiveDevice() }: DeliveryOptions = {}): Promise<Response> {
  const commandId = typeof body.commandId === "string" ? body.commandId : crypto.randomUUID()
  const content = { ...body, commandId }
  const deadline = Date.now() + DELIVERY_PATIENCE_MS
  const line = JSON.stringify([pin.deviceId, pin.account, body.sessionId])
  const ahead = lines.get(line)?.settled
  let leave = () => {}
  const place = { deviceId: pin.deviceId, settled: Promise.all([ahead, new Promise<void>((resolve) => { leave = resolve })]) }
  lines.set(line, place)
  void place.settled.then(() => { if (lines.get(line) === place) lines.delete(line) })
  let waiting = false

  try {
    if (ahead) await pause(DELIVERY_PATIENCE_MS, { signal, until: ahead })
    let failure: unknown
    let delay = FIRST_RETRY_MS
    for (;;) {
      // After a wait another account may be signed in, and must not send this one's message.
      if (Date.now() >= deadline || !pin.current()) {
        throw new Error(failure
          ? `Delivery could not be confirmed. Your draft is retained. Check receipt ${commandId} before sending again.`
          : "This was not sent. Your draft is retained.", { cause: failure })
      }
      try {
        const response = await authFetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(content),
          signal,
          pin,
        })
        if (!isUnreachable(response)) {
          if (response.ok) window.dispatchEvent(new CustomEvent("cogpit-command-accepted", { detail: { commandId, sessionId: body.sessionId } }))
          return response
        }
        failure = new Error(`The machine could not be reached (${response.status})`)
      } catch (error) {
        // `fetch` reports a connection that failed as a TypeError; anything else is not one to wait out.
        if (!(error instanceof TypeError)) throw error
        failure = error
      }
      if (!waiting) {
        waiting = true
        onWaiting?.(true)
      }
      await pause(delay, { signal, events: ["online", REACHABLE_EVENT] })
      delay = Math.min(delay * 2, MAX_RETRY_MS)
    }
  } finally {
    leave()
    if (waiting) onWaiting?.(false)
  }
}

/** Resolves once nothing is on its way to a machine that just became reachable; what waits for it is tried at once. */
export async function deliveriesSettled(deviceId: string): Promise<void> {
  window.dispatchEvent(new Event(REACHABLE_EVENT))
  for (;;) {
    const underway = [...lines.values()].filter((place) => place.deviceId === deviceId)
    if (underway.length === 0) return
    await Promise.all(underway.map((place) => place.settled))
    // The sender takes its answer first.
    await new Promise((resolve) => setTimeout(resolve))
  }
}

export function __resetDeliveriesForTest(): void { lines.clear() }
