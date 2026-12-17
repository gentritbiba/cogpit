import { useCallback, useSyncExternalStore } from "react"
import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"

const change = new EventTarget()

function subscribe(listener: () => void) {
  change.addEventListener("change", listener)
  window.addEventListener("storage", listener)
  return () => {
    change.removeEventListener("change", listener)
    window.removeEventListener("storage", listener)
  }
}

const fallback = new Map<string, boolean>()

export function useFeedbackFlag(name: string): [boolean, (value: boolean) => void] {
  const key = useDeviceScopedKey("cogpit:feedback:" + name)
  const value = useSyncExternalStore(subscribe, () => {
    try {
      return fallback.get(key) ?? (localStorage.getItem(key) === "1")
    } catch {
      return fallback.get(key) ?? false
    }
  })
  const set = useCallback((next: boolean) => {
    try {
      localStorage.setItem(key, next ? "1" : "0")
      fallback.delete(key)
    } catch {
      fallback.set(key, next)
    }
    change.dispatchEvent(new Event("change"))
  }, [key])
  return [value, set]
}

export function openFeedback() {
  window.dispatchEvent(new Event("cogpit-feedback"))
}
