import { useState } from "react"
import type { JsonResult } from "@/lib/jsonRequest"

/** In-flight and error state for one change at a time. */
export function useJsonMutation() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** Resolves to the response on success, or null once the error is shown. */
  async function run<T>(request: () => Promise<JsonResult<T>>): Promise<T | null> {
    setBusy(true)
    setError(null)
    try {
      const result = await request()
      if (result.ok) return result.value
      setError(result.error)
      return null
    } finally {
      setBusy(false)
    }
  }

  return { busy, error, setError, run }
}
