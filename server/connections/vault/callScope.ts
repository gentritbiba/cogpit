import { untilAborted } from "./http"

/** What bounds one piece of upstream work: who asked for it going away, and a clock that stops while a person is being asked. */
export interface CallScope {
  readonly signal: AbortSignal
  /** Ends the work, failing it with `error`. */
  abort(error: unknown): void
  /** Waits for `operation`, or for the end of the scope. */
  race<T>(operation: Promise<T>): Promise<T>
  /** As `race`, with the clock stopped. */
  pause<T>(operation: Promise<T>): Promise<T>
}

/** Run `work` within `limitMs`; `timedOut` makes the error it fails with after that. */
export async function inScope<T>(
  signal: AbortSignal | null,
  limitMs: number,
  timedOut: () => Error,
  work: (scope: CallScope) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const abort = (error: unknown) => controller.abort(error)
  const callerGone = () => abort(signal?.reason)
  let left = limitMs
  let startedAt = 0
  let pauses = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function startClock(): void {
    if (controller.signal.aborted) return
    startedAt = Date.now()
    timer = setTimeout(() => abort(timedOut()), left)
  }

  function stopClock(): void {
    clearTimeout(timer)
    left -= Date.now() - startedAt
  }

  function race<V>(operation: Promise<V>): Promise<V> {
    return untilAborted(operation, controller.signal)
  }

  async function pause<V>(operation: Promise<V>): Promise<V> {
    if (pauses === 0) stopClock()
    pauses += 1
    try {
      return await race(operation)
    } finally {
      pauses -= 1
      if (pauses === 0) startClock()
    }
  }

  if (signal?.aborted) callerGone()
  else signal?.addEventListener("abort", callerGone, { once: true })
  startClock()
  try {
    controller.signal.throwIfAborted()
    return await work({ signal: controller.signal, abort, race, pause })
  } catch (error) {
    // Whatever broke because the scope ended, it ended for one reason.
    throw controller.signal.aborted ? controller.signal.reason : error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", callerGone)
    // Stops what the work left running, such as a form nobody needs answered any more.
    abort(new Error("The call is over"))
  }
}
