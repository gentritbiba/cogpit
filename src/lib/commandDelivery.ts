import { authFetch } from "./auth"
import { LOCAL_DEVICE_ID, pinActiveDevice, type DevicePin } from "./device"

/** How long a message waits for the connection to come back before its draft is handed back. */
export const DELIVERY_PATIENCE_MS = 10 * 60_000
const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 10_000
const REACHABLE_EVENT = "cogpit-device-reachable"
const ANSWER_URL = "/api/ask-user-answer"
/** The `sessionApi` a machine names in its hello since it keeps durable commands. */
const DURABLE_SESSION_API = 2

export interface DeliveryOptions {
  signal?: AbortSignal
  /** Called with true once the command is waiting for a connection, and with false when it stops waiting. */
  onWaiting?: (waiting: boolean) => void
  /** The machine and account it goes to and comes from; the active ones unless given. */
  pin?: DevicePin
  /** When it stops trying; {@link DELIVERY_PATIENCE_MS} from now unless given. */
  deadline?: number
}

/** The last message on its way to each session. */
const lines = new Map<string, Promise<unknown>>()
const underway = new Set<{ deviceId: string; settled: Promise<unknown> }>()
/** Machines known to deliver a repeated command id once, per route. */
const durable = new Set<string>()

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

/** Counts `run` as underway to a machine until it settles. */
async function tracked<T>(deviceId: string, run: () => Promise<T>): Promise<T> {
  const result = run()
  const entry = { deviceId, settled: result.catch(() => {}) }
  underway.add(entry)
  try {
    return await result
  } finally {
    underway.delete(entry)
  }
}

/** Whether a command may be sent again after its answer was lost. An older machine ignores the command id and would act on it twice. */
async function deliversOnce(url: string, pin: DevicePin, signal?: AbortSignal): Promise<boolean> {
  if (pin.deviceId === LOCAL_DEVICE_ID) return true
  const machine = `${pin.deviceId}@${pin.revision}${url}`
  if (durable.has(machine)) return true
  const response = await authFetch("/api/hello", { pin, signal })
  if (isUnreachable(response)) throw new TypeError("The machine could not be reached")
  const hello = response.ok ? await response.json() as { sessionApi?: number; answerReceipts?: number } : {}
  if (url === ANSWER_URL ? !hello.answerReceipts : (hello.sessionApi ?? 0) < DURABLE_SESSION_API) return false
  durable.add(machine)
  return true
}

/** What `work` resolves to, or undefined if it takes past `deadline`. */
function by<T>(deadline: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, deadline - Date.now(), undefined) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/** Runs `send` once every message sent to the session before it is through, or its deadline has passed. */
export function sendInOrder<T>(sessionId: string, { signal, pin }: { signal: AbortSignal; pin: DevicePin }, send: (deadline: number) => Promise<T>): Promise<T> {
  return tracked(pin.deviceId, async () => {
    const deadline = Date.now() + DELIVERY_PATIENCE_MS
    const line = JSON.stringify([pin.deviceId, pin.account, sessionId])
    const ahead = lines.get(line)
    let leave = () => {}
    const place = Promise.all([ahead, new Promise<void>((resolve) => { leave = resolve })])
    lines.set(line, place)
    void place.then(() => { if (lines.get(line) === place) lines.delete(line) })
    try {
      if (ahead) await pause(DELIVERY_PATIENCE_MS, { signal, until: ahead })
      return await send(deadline)
    } finally {
      leave()
    }
  })
}

/**
 * Delivers a command to the machine it was sent from, trying again until the
 * connection is back. Every attempt carries the same durable command id, so
 * one whose answer was lost is not delivered twice.
 */
export function deliverCommand(url: string, body: Record<string, unknown>, { signal, onWaiting, pin = pinActiveDevice(), deadline = Date.now() + DELIVERY_PATIENCE_MS }: DeliveryOptions = {}): Promise<Response> {
  return tracked(pin.deviceId, async () => {
    const commandId = typeof body.commandId === "string" ? body.commandId : crypto.randomUUID()
    let failure: unknown
    let delay = FIRST_RETRY_MS
    try {
      for (;;) {
        try {
          // After a wait another account may be signed in, and must not send this one's message.
          const allowed = () => Date.now() < deadline && pin.current()
          const repeatable = allowed() && (!failure || await by(deadline, deliversOnce(url, pin, signal)))
          if (!repeatable || !allowed()) {
            throw new Error(failure
              ? `Delivery could not be confirmed. Your draft is retained. Check receipt ${commandId} before sending again.`
              : "This was not sent. Your draft is retained.", { cause: failure })
          }
          const response = await authFetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...body, commandId, ...(failure !== undefined && url === ANSWER_URL && { repeated: true }) }),
            signal,
            pin,
          })
          if (!isUnreachable(response)) {
            if (response.ok) window.dispatchEvent(new CustomEvent("cogpit-command-accepted", { detail: { commandId, sessionId: body.sessionId } }))
            return response
          }
          throw new TypeError(`The machine could not be reached (${response.status})`)
        } catch (error) {
          // `fetch` reports a connection that failed as a TypeError; anything else is not one to wait out.
          if (!(error instanceof TypeError)) throw error
          if (!failure) onWaiting?.(true)
          failure = error
        }
        await pause(Math.min(delay, deadline - Date.now()), { signal, events: ["online", REACHABLE_EVENT] })
        delay = Math.min(delay * 2, MAX_RETRY_MS)
      }
    } finally {
      if (failure) onWaiting?.(false)
    }
  })
}

/** Resolves once nothing is on its way to a machine that just became reachable; what waits for it is tried at once. */
export async function deliveriesSettled(deviceId: string): Promise<void> {
  window.dispatchEvent(new Event(REACHABLE_EVENT))
  for (;;) {
    const left = [...underway].filter((entry) => entry.deviceId === deviceId)
    if (left.length === 0) return
    await Promise.all(left.map((entry) => entry.settled))
    // The sender takes its answer first.
    await new Promise((resolve) => setTimeout(resolve))
  }
}

export function __resetDeliveriesForTest(): void {
  lines.clear()
  underway.clear()
  durable.clear()
}
