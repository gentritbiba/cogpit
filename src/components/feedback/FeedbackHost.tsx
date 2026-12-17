import { lazy, Suspense, useEffect, useState } from "react"
import { openFeedback } from "./preferences"

const FeedbackDialog = lazy(() => import("./FeedbackDialog"))

declare global {
  interface Window {
    __cogpitOpenFeedback?: () => void
  }
}

export function FeedbackHost() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.__cogpitOpenFeedback = openFeedback
    window.addEventListener("cogpit-feedback", show)
    return () => {
      delete window.__cogpitOpenFeedback
      window.removeEventListener("cogpit-feedback", show)
    }
  }, [])
  return open ? <Suspense fallback={null}><FeedbackDialog close={() => setOpen(false)} /></Suspense> : null
}
