// ── Sign-ins under way ──────────────────────────────────────────────────
//
// A sign-in happens on the service's own page, in another tab, so it outlives
// whatever button started it: the view may close and the composer's list may
// fold meanwhile. The waiting lives here, and ends when the server says the
// account is connected.

import { useSyncExternalStore } from "react"
import { toast } from "sonner"
import { authFetch } from "@/lib/auth"
import { deviceScopedKey, LOCAL_DEVICE_ID, type DevicePin } from "@/lib/device"
import { readJson } from "@/lib/httpJson"
import type { AdminConnectionsResponse, ConnectionStatus, MyConnectionsResponse, ProviderId, SignInOutcome, SignInStart } from "../../../shared/contracts/connections"
import { ADMIN_CONNECTIONS_PATH, cancelStartedSignIn, MY_CONNECTIONS_PATH, signInOutcomePath, startSignIn, submitSignInCode } from "./api"
import { announceConnectionsChanged } from "./changes"
import { connectedNotice } from "./model"
import { takeCardFor } from "./startHash"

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
  /** How it comes back, as the server said: see `SignInStart`. */
  handoff: SignInStart["handoff"]
  /** Whose page the sign-in service sends the browser to; null for a sign-in that does not go through it. */
  provider: ProviderId | null
}

interface Entry extends PendingSignIn {
  key: string
  /** The server's name for this sign-in, which its status, code and cancel name; null from a server that gives none. */
  attempt: string | null
  source: SignInSource
  /** The machine and account it began on, which every answer about it must still be from. */
  pin: DevicePin
  before: ConnectionStatus
  /** Ends the wait on its own, whether or not the server answers meanwhile. */
  giveUp: ReturnType<typeof setTimeout>
}

/** Keyed by device and account: the same connector id on another machine is another connection. */
const pending = new Map<string, Entry>()
/** Sign-ins that wait for the code Google's page showed, by the same keys: `wrong` when the last one entered was not it. */
const codes = new Map<string, NonNullable<SignInOutcome["code"]>>()
const listeners = new Set<() => void>()
/** Sign-ins on their way to a code: see `switchToCode`. */
const switching = new Set<Entry>()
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
  codes.delete(entry.key)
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

/** For a server that names no sign-in: connected since it began, by anyone's sign-in. */
function settle(entry: Entry, status: ConnectionStatus | undefined): void {
  if (pending.get(entry.key) !== entry || !entry.pin.current() || status?.state !== "connected") return
  const { before } = entry
  if (before.state === "connected" && status.connectedAt === before.connectedAt) return
  connectedNow(entry, status)
}

function connectedNow(entry: Entry, status: Pick<ConnectionStatus, "account">): void {
  forget(entry)
  toast.success(connectedNotice(entry.name, status))
  announceConnectionsChanged()
}

function outcomeFrom(body: Record<string, unknown>): SignInOutcome {
  return {
    connected: body.connected === true,
    account: typeof body.account === "string" ? body.account : null,
    failed: typeof body.failed === "string" ? body.failed : null,
    code: body.code === "needed" || body.code === "wrong" ? body.code : null,
  }
}

/**
 * How a sign-in that finishes on the server stands (`SignInOutcome`), such as
 * one through the sign-in service, whose page cannot say: why it did not
 * connect, or that it waits for a code. Null when it cannot be read, as from a
 * server that predates it.
 */
async function readOutcome(id: string, attempt: string, pin: DevicePin): Promise<SignInOutcome | null> {
  try {
    const res = await authFetch(signInOutcomePath(id, attempt), { pin, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
    const body = res.ok ? await readJson(res) : null
    return body && outcomeFrom(body)
  } catch {
    return null
  }
}

/** Stops waiting for a sign-in that connected or failed, saying so; false for one that did neither. Its notice names the account it connected. */
function endedAs(entry: Entry, outcome: SignInOutcome): boolean {
  if (outcome.connected) {
    connectedNow(entry, outcome)
    return true
  }
  if (outcome.failed === null) return false
  forget(entry)
  toast.error(outcome.failed)
  announceConnectionsChanged()
  return true
}

/** How this sign-in stands, whatever another sign-in to the connection, in another tab, did. */
async function settleOutcome(entry: Entry, attempt: string): Promise<void> {
  if (pending.get(entry.key) !== entry || !entry.pin.current()) return
  const outcome = await readOutcome(entry.id, attempt, entry.pin)
  // Another machine or account came on screen while it was read: the answer is not this sign-in's.
  if (outcome === null || pending.get(entry.key) !== entry || !entry.pin.current()) return
  if (endedAs(entry, outcome)) return
  if ((codes.get(entry.key) ?? null) === outcome.code) return
  if (outcome.code === null) codes.delete(entry.key)
  else codes.set(entry.key, outcome.code)
  changed()
}

async function poll(): Promise<void> {
  if (polling) return
  polling = true
  try {
    // Requests go to the machine on screen, so the others' sign-ins wait until theirs is.
    const here = [...pending.values()].filter((entry) => entry.key === keyOf(entry.id))
    // A server that names its sign-ins says how each went; for one that does not, the connection's state does.
    const unnamed = here.filter((entry) => entry.attempt === null)
    for (const source of new Set(unnamed.map((entry) => entry.source))) {
      const statuses = await readStatuses(source)
      if (!statuses) continue
      for (const entry of unnamed) if (entry.source === source) settle(entry, statuses.get(entry.id))
    }
    for (const entry of here) if (entry.attempt !== null) await settleOutcome(entry, entry.attempt)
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
export function beginSignIn(target: SignInTarget, source: SignInSource, pin: DevicePin): Promise<string | null> {
  return start(target, source, pin, null)
}

/** As `beginSignIn`. `after` is the sign-in this one starts over with a code: once that is cancelled from here, nothing new is wanted. */
async function start(target: SignInTarget, source: SignInSource, pin: DevicePin, after: Entry | null): Promise<string | null> {
  const key = keyOf(target.id)
  const card = takeCardFor(pin)
  // Through the hub, the machine's own address is not this browser's: Google's code is sure to reach it.
  const handoff = after !== null || pin.deviceId !== LOCAL_DEVICE_ID ? "code" : undefined
  const started = await startSignIn(target.id, { ...(handoff && { handoff }), ...(card !== null && { card }) }, pin)
  if (!pin.current()) return SWITCHED
  if (!started.ok) return started.error
  const { url } = started.value
  // A server that predates sign-in ids names none.
  const attempt = started.value.attempt ?? null
  const unwanted = after !== null && pending.get(key) !== after
  if (unwanted || !isWebAddress(url)) {
    if (attempt !== null) void cancelStartedSignIn(target.id, attempt, pin)
    return unwanted ? null : "The server sent a sign-in page that cannot be opened."
  }
  const replaced = pending.get(key)
  if (replaced) forget(replaced)
  const entry: Entry = {
    key,
    attempt,
    id: target.id,
    name: target.name,
    url,
    blocked: !openPage(url),
    handoff: started.value.handoff ?? null,
    // Older servers name no provider: only Google signs in through their sign-in service.
    provider: started.value.handoff ? started.value.provider ?? "google" : null,
    source,
    pin,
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
  const cancelled = await cancelStartedSignIn(id, entry.attempt)
  if (!cancelled.ok) toast.error(`Could not cancel the ${entry.name} sign-in. ${cancelled.error}`)
  // It may have finished just before.
  announceConnectionsChanged()
}

/** The sign-in under way for a connection, or null. */
export function usePendingSignIn(id: string): PendingSignIn | null {
  const read = () => pending.get(keyOf(id)) ?? null
  return useSyncExternalStore(subscribe, read, read)
}

/** Whether the sign-in under way for a connection waits for the code Google's page showed. */
export function usePendingCode(id: string): SignInOutcome["code"] {
  const read = () => codes.get(keyOf(id)) ?? null
  return useSyncExternalStore(subscribe, read, read)
}

/**
 * A sign-in whose browser was to come back to this computer, which did not:
 * cancelled, then started again with a code. One that connected or failed
 * first ends as it did instead. Resolves to an error to show, or null.
 */
export async function switchToCode(id: string): Promise<string | null> {
  const entry = pending.get(keyOf(id))
  if (!entry) return "This sign-in is over. Connect again."
  if (!entry.pin.current()) return SWITCHED
  if (entry.attempt === null) return "This server cannot take a code. Update Cogpit on it."
  // A second click while the first is on its way would start a second code sign-in.
  if (switching.has(entry)) return null
  switching.add(entry)
  try {
    const cancelled = await cancelStartedSignIn(id, entry.attempt, entry.pin)
    // Cancelled from here, or ended, meanwhile.
    if (pending.get(entry.key) !== entry) return null
    if (!entry.pin.current()) {
      // One whose cancel did not get through is still under way, for its own account to finish or cancel.
      if (cancelled.ok) forget(entry)
      return SWITCHED
    }
    if (!cancelled.ok) return cancelled.error
    if (endedAs(entry, outcomeFrom(cancelled.value))) return null
    const failed = await start({ id: entry.id, name: entry.name, status: entry.before }, entry.source, entry.pin, entry)
    // Its own sign-in is cancelled, whether or not the new one started.
    forget(entry)
    return failed
  } finally {
    switching.delete(entry)
  }
}

/** Sends the code Google's page showed for the sign-in under way, to the machine and account it began on. Resolves to an error to show, or null. */
export async function sendSignInCode(id: string, code: string): Promise<string | null> {
  const key = keyOf(id)
  const entry = pending.get(key)
  if (!entry) return "This sign-in is over. Connect again."
  if (!entry.pin.current()) return SWITCHED
  if (entry.attempt === null) return "This server cannot take a code. Update Cogpit on it."
  const sent = await submitSignInCode(id, entry.attempt, code, entry.pin)
  if (!sent.ok) return sent.error
  if (pending.get(key) === entry && codes.delete(key)) changed()
  return null
}

export function __resetSignInsForTest(): void {
  for (const entry of [...pending.values()]) forget(entry)
}
