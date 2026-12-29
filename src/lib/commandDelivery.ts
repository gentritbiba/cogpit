import { authFetch } from "./auth"
import { pinActiveDevice } from "./device"

/** How long a message waits for the connection to come back before its draft is handed back. */
export const DELIVERY_PATIENCE_MS = 10 * 60_000
const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 10_000

interface DeliveryOptions {
  signal?: AbortSignal
  /** Called with true once the message is waiting for a connection, and with false when it stops waiting. */
  onWaiting?: (waiting: boolean) => void
}

/** The last message of each session waiting for a connection; later ones go after it, in the order they were sent. */
const waiting = new Map<string, Promise<unknown>>()

/** Nothing reached the machine: a gateway in between answered for it, or the hub could not reach it. */
function isUnreachable(response: Response): boolean {
  if (response.ok || response.status < 502) return false
  return response.headers.get("X-Cogpit-Hub-Error") === "DEVICE_UNREACHABLE"
    || !response.headers.get("Content-Type")?.includes("json")
}

/** Resolves after `ms`, or as soon as the browser is back online; rejects when `signal` aborts. */
function connectionPause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => () => {
      clearTimeout(timer)
      window.removeEventListener("online", online)
      signal?.removeEventListener("abort", aborted)
      finish()
    }
    const online = settle(resolve)
    const aborted = settle(() => reject(signal?.reason))
    const timer = setTimeout(online, ms)
    window.addEventListener("online", online)
    signal?.addEventListener("abort", aborted)
    if (signal?.aborted) aborted()
  })
}

/** `turn`, unless `signal` aborts first. */
function orAborted(turn: Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return turn
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    if (signal.aborted) return aborted()
    signal.addEventListener("abort", aborted, { once: true })
    void turn.then(resolve).finally(() => signal.removeEventListener("abort", aborted))
  })
}

/**
 * Delivers a command to the machine it was sent from, trying again until the
 * connection is back. Every attempt carries the same durable command id, so
 * one whose answer was lost is not delivered twice.
 */
export async function deliverCommand(url: string, body: Record<string, unknown>, { signal, onWaiting }: DeliveryOptions = {}): Promise<Response> {
  const commandId = typeof body.commandId === "string" ? body.commandId : crypto.randomUUID()
  const content = { ...body, commandId }
  const pin = pinActiveDevice()
  const line = JSON.stringify([pin.deviceId, pin.account, body.sessionId])
  const deadline = Date.now() + DELIVERY_PATIENCE_MS
  let delay = FIRST_RETRY_MS
  const place: { leave?: () => void } = {}

  /** Takes a place behind the messages already waiting. */
  const joinLine = async () => {
    const ahead = waiting.get(line)
    const turn = Promise.all([ahead, new Promise<void>((resolve) => { place.leave = resolve })])
    waiting.set(line, turn)
    void turn.then(() => { if (waiting.get(line) === turn) waiting.delete(line) })
    onWaiting?.(true)
    if (ahead) await orAborted(ahead, signal)
  }

  try {
    if (waiting.has(line)) await joinLine()
    let failure: unknown
    for (;;) {
      // After a wait another account may be signed in, and must not send this one's message.
      if (place.leave && (Date.now() >= deadline || !pin.current())) {
        throw new Error(`Delivery could not be confirmed. Your draft is retained. Check receipt ${commandId} before sending again.`, { cause: failure })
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
      if (!place.leave) await joinLine()
      await connectionPause(delay, signal)
      delay = Math.min(delay * 2, MAX_RETRY_MS)
    }
  } finally {
    if (place.leave) {
      place.leave()
      onWaiting?.(false)
    }
  }
}
