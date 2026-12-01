import { useEffect, useState } from "react"

import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"
import { fetchStartFolder } from "@/lib/folders"

/**
 * The folder the server starts this person's work in, asked for once `enabled`
 * turns on; null until it answers, or where it leaves the choice to them.
 */
export function useStartFolder(enabled: boolean): string | null {
  const scope = useDeviceScopedKey("start-folder")
  const [answer, setAnswer] = useState<{ scope: string; path: string | null } | null>(null)

  useEffect(() => {
    if (!enabled) return
    let current = true
    fetchStartFolder().then((path) => {
      if (current) setAnswer({ scope, path })
    }, () => undefined)
    return () => { current = false }
  }, [enabled, scope])

  return answer?.scope === scope ? answer.path : null
}
