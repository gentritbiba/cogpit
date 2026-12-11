import { useCallback, useEffect, useState } from "react"
import { hubFetch } from "@/lib/auth"
import { LOCAL_DEVICE_ID, withBase } from "@/lib/device"
import { fetchScreenStatus } from "@/lib/screenApi"
import type { ScreenStatus } from "../../shared/screen/types"

export type ScreenStatusState =
  | { kind: "loading" }
  /** The machine runs a Cogpit without Screen. */
  | { kind: "too-old" }
  /** The machine keeps its screen from this caller (`FORBIDDEN`): only its administrator may use it. */
  | { kind: "forbidden" }
  | { kind: "failed"; error: string }
  | { kind: "ready"; status: ScreenStatus }

/** A remote machine says in its hello whether it has Screen; this one always does. */
async function hasScreenApi(deviceId: string): Promise<boolean> {
  if (deviceId === LOCAL_DEVICE_ID) return true
  try {
    const response = await hubFetch(withBase("/api/hello", deviceId))
    if (!response.ok) return true
    const hello = await response.json() as { screenApi?: unknown }
    return typeof hello.screenApi === "number" && hello.screenApi >= 1
  } catch {
    // Unreachable: the status call says so in its own words.
    return true
  }
}

/**
 * A machine's screen status, read while `active`; `refresh` reads it again.
 * With `recheckMs`, it is read again that long after each read settles, and a
 * failed recheck keeps the status already shown.
 */
export function useScreenStatus(
  deviceId: string,
  active: boolean,
  recheckMs: number | null = null,
): { state: ScreenStatusState; refresh: () => void } {
  const [state, setState] = useState<ScreenStatusState>({ kind: "loading" })
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    if (!active) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (recheck: boolean): Promise<void> => {
      const next = await readStatus(deviceId)
      if (!current) return
      if (next.kind === "ready" || !recheck) setState(next)
      if (recheckMs !== null) timer = setTimeout(() => void read(true), recheckMs)
    }
    void read(false)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [deviceId, active, generation, recheckMs])

  const refresh = useCallback(() => setGeneration((value) => value + 1), [])
  return { state, refresh }
}

async function readStatus(deviceId: string): Promise<Exclude<ScreenStatusState, { kind: "loading" }>> {
  if (!(await hasScreenApi(deviceId))) return { kind: "too-old" }
  const result = await fetchScreenStatus(deviceId)
  if (result.ok) return { kind: "ready", status: result.value }
  if (result.status === 404) return { kind: "too-old" }
  if (result.status === 401 || result.status === 403) return { kind: "forbidden" }
  return { kind: "failed", error: result.error }
}
