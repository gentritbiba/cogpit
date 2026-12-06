import { useEffect, useSyncExternalStore } from "react"
import { useDeviceId } from "@/contexts/DevicePaneContext"
import { authFetch } from "@/lib/auth"
import { deviceScope, LOCAL_DEVICE_ID, withBase } from "@/lib/device"
import { readJson } from "@/lib/httpJson"
import { CONNECTIONS_API } from "../../../shared/contracts/connections"

/**
 * Whether a machine reached through the hub serves Connections, from its
 * `/api/hello`. One that predates them answers the routes with 404, so nothing
 * asks it for connections until it has said it serves them; its own server,
 * which served this page, always does. While anything showing connections is
 * mounted, a machine that could not answer is asked again soon, and one that
 * answered it is too old is asked again now and then: it may be updated.
 */

const RETRY_FAILED_MS = 5_000
const RECHECK_OLD_MS = 60_000
/** For the whole answer, body included: a machine that stalls counts as one that could not say. */
const ANSWER_DEADLINE_MS = 10_000

type Answer = "serves" | "older" | "failed"

/** By device scope, so a machine whose connection changed is asked afresh. A new object per answer. */
const known = new Map<string, { answer: Answer; at: number }>()
const asking = new Set<string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

async function readHello(deviceId: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  const res = await authFetch(withBase("/api/hello", deviceId), { signal })
  return res.ok ? readJson(res) : null
}

async function ask(deviceId: string, scope: string): Promise<void> {
  if (asking.has(scope)) return
  asking.add(scope)
  let answer: Answer = "failed"
  const reading = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const hello = await Promise.race([
      readHello(deviceId, reading.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The machine did not answer in time")), ANSWER_DEADLINE_MS)
      }),
    ])
    if (hello) answer = typeof hello.connectionsApi === "number" && hello.connectionsApi >= CONNECTIONS_API ? "serves" : "older"
  } catch {
    // Unreachable or stalled for now: asked again below.
  } finally {
    clearTimeout(timer)
    reading.abort()
    asking.delete(scope)
    known.set(scope, { answer, at: Date.now() })
    for (const listener of listeners) listener()
  }
}

/** Whether the machine this pane shows serves Connections; null until it has said. */
export function useConnectionsApi(): boolean | null {
  const deviceId = useDeviceId()
  const scope = deviceScope(deviceId)
  const read = () => (deviceId === LOCAL_DEVICE_ID ? null : known.get(scope) ?? null)
  const entry = useSyncExternalStore(subscribe, read, read)

  // Each answer is a new entry, so this runs again after every one.
  useEffect(() => {
    if (deviceId === LOCAL_DEVICE_ID || entry?.answer === "serves") return
    const after = entry === null ? 0 : entry.at + (entry.answer === "failed" ? RETRY_FAILED_MS : RECHECK_OLD_MS) - Date.now()
    const timer = setTimeout(() => void ask(deviceId, scope), Math.max(0, after))
    return () => clearTimeout(timer)
  }, [deviceId, scope, entry])

  if (deviceId === LOCAL_DEVICE_ID) return true
  return entry?.answer === "serves" ? true : entry?.answer === "older" ? false : null
}

export function __resetConnectionsApiForTest(): void {
  known.clear()
  asking.clear()
}
