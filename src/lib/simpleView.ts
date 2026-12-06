import { useSyncExternalStore } from "react"

import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"
import { useEditionIdentity } from "@/edition/hooks"

/**
 * The quieter app: only what it takes to ask for something and read the
 * answer. An account that does not run the server starts with it, anyone can
 * turn it on or off, and the choice is kept per account in this browser.
 */

const listeners = new Set<() => void>()
/** Choices made while storage could not hold them. */
const unsaved = new Map<string, string>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener("storage", listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", listener)
  }
}

function readChoice(key: string): string | null {
  try {
    return localStorage.getItem(key) ?? unsaved.get(key) ?? null
  } catch {
    return unsaved.get(key) ?? null
  }
}

/** Whether this pane shows the simple view, and the switch for it. */
export function useSimpleView(): [boolean, (on: boolean) => void] {
  const key = useDeviceScopedKey("cogpit:simple-view")
  const identity = useEditionIdentity()
  const choice = useSyncExternalStore(subscribe, () => readChoice(key), () => null)
  const simple = choice === null ? identity.user !== null && !identity.can("configWrite") : choice === "1"
  const setSimple = (on: boolean) => {
    const choice = on ? "1" : "0"
    try {
      localStorage.setItem(key, choice)
      unsaved.delete(key)
    } catch {
      unsaved.set(key, choice)
    }
    for (const listener of [...listeners]) listener()
  }
  return [simple, setSimple]
}
