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

/** A machine's screen status, read while `active`; `refresh` reads it again. */
export function useScreenStatus(deviceId: string, active: boolean): { state: ScreenStatusState; refresh: () => void } {
  const [state, setState] = useState<ScreenStatusState>({ kind: "loading" })
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    if (!active) return
    let current = true
    void (async () => {
      if (!(await hasScreenApi(deviceId))) {
        if (current) setState({ kind: "too-old" })
        return
      }
      const result = await fetchScreenStatus(deviceId)
      if (!current) return
      if (result.ok) setState({ kind: "ready", status: result.value })
      else if (result.status === 404) setState({ kind: "too-old" })
      else if (result.status === 401 || result.status === 403) setState({ kind: "forbidden" })
      else setState({ kind: "failed", error: result.error })
    })()
    return () => {
      current = false
    }
  }, [deviceId, active, generation])

  const refresh = useCallback(() => setGeneration((value) => value + 1), [])
  return { state, refresh }
}
