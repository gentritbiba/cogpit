import { useEffect, useState } from "react"
import type { DevicePin } from "@/lib/device"
import { authFetch } from "@/lib/auth"

interface FeedbackInfo {
  system?: string
  windows: boolean
  usageData: boolean
}

export function useFeedbackInfo(pin?: DevicePin) {
  const [changed, setChanged] = useState(false)
  const [info, setInfo] = useState<FeedbackInfo | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      const response = await authFetch("/api/feedback", { pin, signal: controller.signal })
      if (response.status === 409 || (pin && !pin.current())) setChanged(true)
      else if (response.ok) setInfo(await response.json())
    }
    void read().catch(() => {})
    return () => controller.abort()
  }, [pin])
  return { info, changed }
}
