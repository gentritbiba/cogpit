import type { SignInNamespace } from "../relay"
import { SignIn, type SignInStorage } from "../signIn"

type StorageStep = keyof SignInStorage

/** Durable Objects in memory: one SignIn per name, with storage and an alarm of its own. */
export interface MemorySignIns extends SignInNamespace {
  /** The next `step` of any sign-in's storage fails, as a write that does not land. */
  failNext(step: StorageStep): void
  /** What the sign-in `id` keeps; null once nothing is left of it. */
  stored(id: string): unknown
  /** Whether the sign-in `id` has an alarm set. */
  alarmed(id: string): boolean
  /** Fires the alarms that are due. */
  ringAlarms(): Promise<void>
}

interface Held {
  object: SignIn
  data: Map<string, unknown>
  alarm: number | null
}

export function memorySignIns(): MemorySignIns {
  const objects = new Map<string, Held>()
  const failing = new Set<StorageStep>()

  function step<T>(name: StorageStep, run: () => T): Promise<T> {
    if (failing.delete(name)) return Promise.reject(new Error(`${name} failed`))
    return Promise.resolve(run())
  }

  function objectOf(name: string): Held {
    const known = objects.get(name)
    if (known) return known
    const data = new Map<string, unknown>()
    const storage: SignInStorage = {
      get: <T>(key: string) => step("get", () => structuredClone(data.get(key)) as T | undefined),
      put: (key, value) => step("put", () => void data.set(key, structuredClone(value))),
      deleteAll: () => step("deleteAll", () => data.clear()),
      setAlarm: (time) => step("setAlarm", () => void (held.alarm = time)),
      deleteAlarm: () => step("deleteAlarm", () => void (held.alarm = null)),
    }
    const held: Held = { object: new SignIn({ storage }), data, alarm: null }
    objects.set(name, held)
    return held
  }

  return {
    failNext: (name) => void failing.add(name),
    idFromName: (name) => name,
    get: (id) => ({ fetch: (url, init) => objectOf(String(id)).object.fetch(new Request(url, init)) }),
    stored: (id) => objects.get(id)?.data.get("sign-in") ?? null,
    alarmed: (id) => (objects.get(id)?.alarm ?? null) !== null,
    async ringAlarms() {
      for (const held of objects.values()) {
        if (held.alarm === null || held.alarm > Date.now()) continue
        held.alarm = null
        await held.object.alarm()
      }
    },
  }
}
