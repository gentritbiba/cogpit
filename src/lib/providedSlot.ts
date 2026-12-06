import { useSyncExternalStore } from "react"

/** One thing a mounted part of the app provides and others use from anywhere, such as how to open a terminal. */
export interface ProvidedSlot<T> {
  /** Returns the withdrawal, which does nothing once another provider has taken over. */
  provide(value: T): () => void
  get(): T | null
  useProvided(): T | null
}

export function createProvidedSlot<T>(): ProvidedSlot<T> {
  let current: T | null = null
  const listeners = new Set<() => void>()
  const set = (next: T | null) => {
    current = next
    for (const listener of [...listeners]) listener()
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const get = () => current
  return {
    provide(value) {
      set(value)
      return () => { if (current === value) set(null) }
    },
    get,
    useProvided: () => useSyncExternalStore(subscribe, get, () => null),
  }
}
