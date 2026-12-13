import { useSyncExternalStore } from "react"

let shown = true

function subscribe(listener: () => void): () => void {
  const hide = () => {
    shown = false
    listener()
  }
  const show = () => {
    shown = true
    listener()
  }
  window.addEventListener("pagehide", hide)
  window.addEventListener("pageshow", show)
  return () => {
    window.removeEventListener("pagehide", hide)
    window.removeEventListener("pageshow", show)
  }
}

/**
 * False while the page is left or kept in the back/forward cache, where it
 * still runs its connections: whatever it holds open there should close.
 */
export function usePageShown(): boolean {
  return useSyncExternalStore(subscribe, () => shown, () => true)
}
