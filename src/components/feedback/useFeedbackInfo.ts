import { useEffect, useState } from "react"
import { authFetch } from "@/lib/auth"

interface FeedbackInfo {
  system?: string
  windows: boolean
  usageData: boolean
}

export function useFeedbackInfo() {
  const [info, setInfo] = useState<FeedbackInfo | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      const response = await authFetch("/api/feedback", { signal: controller.signal })
      if (response.ok) setInfo(await response.json())
    }
    void read().catch(() => {})
    return () => controller.abort()
  }, [])
  return info
}
