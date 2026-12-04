// ── Sign-ins under way ──────────────────────────────────────────────────
//
// A sign-in happens on the service's own page, in another tab, so it outlives
// whatever button started it: the view may close and the composer's list may
// fold meanwhile. The waiting lives here, and ends when the server says the
// account is connected.

import { useSyncExternalStore } from "react"
import { toast } from "sonner"
import { authFetch } from "@/lib/auth"
import { deviceScopedKey, type DevicePin } from "@/lib/device"
import { readJson } from "@/lib/httpJson"
import type { AdminConnectionsResponse, ConnectionStatus, MyConnectionsResponse } from "../../../shared/contracts/connections"
import { ADMIN_CONNECTIONS_PATH, cancelStartedSignIn, MY_CONNECTIONS_PATH, startSignIn } from "./api"
import { announceConnectionsChanged } from "./changes"
import { connectedNotice } from "./model"

const POLL_MS = 2_000
const GIVE_UP_MS = 10 * 60_000
/** A read that hangs must not hold up the ones after it. */
const READ_TIMEOUT_MS = 10_000

/** Where the connection's status is listed: among the caller's own, or the team's as an admin sees them. */
export type SignInSource = "mine" | "admin"

export interface SignInTarget {
  id: string
  name: string
  status: ConnectionStatus
}

export interface PendingSignIn {
  id: string
  name: string
  url: string
  /** The page could not be opened from here, so the person has to. */
  blocked: boolean
}

interface Entry extends PendingSignIn {
  key: string
  source: SignInSource
  before: ConnectionStatus
  /** Ends the wait on its own, whether or not the server answers meanwhile. */
  giveUp: ReturnType<typeof setTimeout>
}

/** Keyed by device and account: the same connector id on another machine is another connection. */
const pending = new Map<string, Entry>()
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null
let polling = false

function keyOf(id: string): string {
  return deviceScopedKey(`sign-in:${id}`)
}

function changed(): void {
  if (pending.size > 0 && timer === null) {
    timer = setInterval(() => void poll(), POLL_MS)
    window.addEventListener("focus", poll)
  } else if (pending.size === 0 && timer !== null) {
    clearInterval(timer)
    timer = null
    window.removeEventListener("focus", poll)
  }
  for (const listener of listeners) listener()
}

function forget(entry: Entry): void {
  clearTimeout(entry.giveUp)
  if (pending.get(entry.key) !== entry) return
  pending.delete(entry.key)
  changed()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

async function readStatuses(source: SignInSource): Promise<Map<string, ConnectionStatus> | null> {
  try {
    const path = source === "mine" ? MY_CONNECTIONS_PATH : ADMIN_CONNECTIONS_PATH
    const res = await authFetch(path, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
    const body = res.ok ? await readJson(res) : null
    if (!body) return null
    if (source === "mine") {
      const { connections } = body as unknown as MyConnectionsResponse
      return new Map(connections.map(({ id, status }) => [id, status]))
    }
    const { connectors } = body as unknown as AdminConnectionsResponse
    return new Map(connectors.flatMap(({ id, shared }) => (shared ? [[id, shared]] : [])))
  } catch {
    return null
  }
}

function settle(entry: Entry, status: ConnectionStatus | undefined): void {
  if (pending.get(entry.key) !== entry || status?.state !== "connected") return
  const { before } = entry
  if (before.state === "connected" && status.connectedAt === before.connectedAt) return
  forget(entry)
  toast.success(connectedNotice(entry.name, status))
  announceConnectionsChanged()
}

async function poll(): Promise<void> {
  if (polling) return
  polling = true
  try {
    // Requests go to the machine on screen, so the others' sign-ins wait until theirs is.
    const here = [...pending.values()].filter((entry) => entry.key === keyOf(entry.id))
    for (const source of new Set(here.map((entry) => entry.source))) {
      const statuses = await readStatuses(source)
      if (!statuses) continue
      for (const entry of here) {
        if (entry.source === source) settle(entry, statuses.get(entry.id))
      }
    }
  } finally {
    polling = false
  }
}

/** Opens a page in a new tab that cannot reach back into this one; false when the browser would not. */
function openPage(url: string): boolean {
  const page = window.open(url, "_blank")
  if (!page) return false
  page.opener = null
  return true
}

function isWebAddress(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** What a flow pinned to one machine and account says when either changed before it was done. */
export const SWITCHED = "You switched to another machine or account, so nothing more was sent. Connect it again here."

/**
 * Starts a sign-in and waits for it in the background. Resolves to an error to
 * show, or null. `pin` keeps it on the machine and account it began on: a
 * switch while it starts opens nothing and waits for nothing.
 */
export async function beginSignIn(target: SignInTarget, source: SignInSource, pin: DevicePin): Promise<string | null> {
  const key = keyOf(target.id)
  const started = await startSignIn(target.id, pin)
  if (!started.ok) return started.error
  if (!pin.current()) return SWITCHED
  const { url } = started.value
  if (!isWebAddress(url)) return "The server sent a sign-in page that cannot be opened."
  const replaced = pending.get(key)
  if (replaced) forget(replaced)
  const entry: Entry = {
    key,
    id: target.id,
    name: target.name,
    url,
    blocked: !openPage(url),
    source,
    before: target.status,
    giveUp: setTimeout(() => {
      forget(entry)
      toast.error(`The ${target.name} sign-in page ran out of time. Connect again when you are ready.`)
    }, GIVE_UP_MS),
  }
  pending.set(key, entry)
  changed()
  return null
}

/** Stops waiting, and has the server refuse the page if it is finished after all. */
export async function cancelSignIn(id: string): Promise<void> {
  const entry = pending.get(keyOf(id))
  if (!entry) return
  forget(entry)
  const cancelled = await cancelStartedSignIn(id)
  if (!cancelled.ok) toast.error(`Could not cancel the ${entry.name} sign-in. ${cancelled.error}`)
  // It may have finished just before.
  announceConnectionsChanged()
}

/** The sign-in under way for a connection, or null. */
export function usePendingSignIn(id: string): PendingSignIn | null {
  const read = () => pending.get(keyOf(id)) ?? null
  return useSyncExternalStore(subscribe, read, read)
}

export function __resetSignInsForTest(): void {
  for (const entry of [...pending.values()]) forget(entry)
}
