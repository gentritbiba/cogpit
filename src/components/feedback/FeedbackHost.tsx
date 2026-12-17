import { lazy, Suspense, useEffect, useState } from "react"
import { pinActiveDevice, type DevicePin } from "@/lib/device"
import { openFeedback } from "./preferences"

const FeedbackDialog = lazy(() => import("./FeedbackDialog"))

declare global {
  interface Window {
    __cogpitOpenFeedback?: () => void
  }
}

export function FeedbackHost() {
  const [pin, setPin] = useState<DevicePin | null>(null)
  useEffect(() => {
    const show = () => {
      const device = pinActiveDevice()
      setPin(current => current ?? device)
    }
    window.__cogpitOpenFeedback = openFeedback
    window.addEventListener("cogpit-feedback", show)
    return () => {
      delete window.__cogpitOpenFeedback
      window.removeEventListener("cogpit-feedback", show)
    }
  }, [])
  return pin ? <Suspense fallback={null}><FeedbackDialog pin={pin} close={() => setPin(null)} /></Suspense> : null
}
