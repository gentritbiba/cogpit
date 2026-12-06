import { useCallback, useEffect, useRef, useState } from "react"
import { authFetch } from "@/lib/auth"
import { readError, readJson } from "@/lib/httpJson"

export interface JsonResource<T> {
  /**
   * The last good answer. It stays up while a new request is in flight, and
   * through a failed refresh of the same path, but never stands in for a
   * different path that failed.
   */
  data: T | null
  error: string | null
  /** The last read failed because the server said it cannot serve this right now (503); `error` says why. */
  unavailable: boolean
  loading: boolean
  refresh: () => void
  /** Shows what a change answered, or is expected to, instead of any read still in flight. */
  replace: (next: T | ((current: T) => T)) => void
}

interface ResourceState<T> {
  data: T | null
  dataPath: string | null
  error: string | null
  unavailable: boolean
  loading: boolean
}

class ReadError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message)
  }
}

async function fetchJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await authFetch(path, { signal })
  if (!res.ok) throw new ReadError(await readError(res, `Request failed (${res.status})`), res.status)
  // A server without the route answers with the app shell, which is not JSON.
  const data = await readJson(res)
  if (!data) throw new ReadError("The server returned an unexpected response", null)
  return data as T
}

/** Endpoints answer JSON, so only a change to the answer is a function. */
function isUpdate<T>(next: T | ((current: T) => T)): next is (current: T) => T {
  return typeof next === "function"
}

/** GET a JSON endpoint on the active device, as the account the caller holds there. */
export function useJsonResource<T>(path: string): JsonResource<T> {
  const [state, setState] = useState<ResourceState<T>>({ data: null, dataPath: null, error: null, unavailable: false, loading: true })
  const [generation, setGeneration] = useState(0)
  const reading = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    setState((prev) => ({ ...prev, loading: true, error: null, unavailable: false }))
    fetchJson<T>(path, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ data, dataPath: path, error: null, unavailable: false, loading: false })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : "Request failed"
        const unavailable = error instanceof ReadError && error.status === 503
        setState((prev) => {
          const sameData = prev.dataPath === path
          return { data: sameData ? prev.data : null, dataPath: sameData ? path : null, error: message, unavailable, loading: false }
        })
      })
    return () => controller.abort()
  }, [path, generation])

  const refresh = useCallback(() => setGeneration((value) => value + 1), [])
  const replace = useCallback((next: T | ((current: T) => T)) => {
    reading.current?.abort()
    setState((prev) => {
      if (!isUpdate(next)) return { data: next, dataPath: path, error: null, unavailable: false, loading: false }
      return { ...prev, data: prev.data === null ? null : next(prev.data), loading: false }
    })
  }, [path])

  return { data: state.data, error: state.error, unavailable: state.unavailable, loading: state.loading, refresh, replace }
}
