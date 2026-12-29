import { useEffect, useSyncExternalStore } from "react"

import type { AgentKind } from "../../../shared/session/agent-descriptors"
import { deviceScopedKey } from "@/lib/device"
import { AGENT_DISPLAY_ORDER } from "./presentation"
import { fetchProviderUpdates, type ProviderUpdateInfo } from "@/lib/providerUpdates"

/**
 * Which agent CLIs the active machine can run, from `/api/provider-updates`.
 * One copy per device and signed-in account, for the provider picker, the
 * not-installed notice, the sign-in command and the update banner. Another
 * machine's answer is never shown: the store is keyed by device scope, and an
 * answer that arrives after the scope changed is dropped.
 */

const snapshots = new Map<string, readonly ProviderUpdateInfo[]>()
/** When each scope's agents were last asked about. */
const askedAt = new Map<string, number>()
const inFlight = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()

/** The device scope availability is kept under; capture it before awaiting work that reports back. */
export function agentAvailabilityScope(): string {
  return deviceScopedKey("agent-availability")
}

function notify(): void {
  for (const listener of listeners) listener()
}

/** Ask the active machine again; concurrent callers share one request. A failed check keeps the last answer. */
export function refreshAgentAvailability(): Promise<void> {
  const scope = agentAvailabilityScope()
  const pending = inFlight.get(scope)
  if (pending) return pending
  const request = fetchProviderUpdates()
    .then((next) => {
      if (agentAvailabilityScope() !== scope) return
      snapshots.set(scope, next)
      askedAt.set(scope, Date.now())
      notify()
    }, () => undefined)
    .finally(() => { inFlight.delete(scope) })
  inFlight.set(scope, request)
  return request
}

/**
 * Replace one agent's entry under `scope`, the device the answer came from,
 * e.g. an update run's result. Never the active scope: that may be another
 * machine by the time the answer lands.
 */
export function replaceAgentAvailability(info: ProviderUpdateInfo, scope: string): void {
  const current = snapshots.get(scope)
  if (!current) return
  snapshots.set(scope, current.map((entry) => (entry.provider === info.provider ? { ...info, defaultAccountId: info.defaultAccountId ?? entry.defaultAccountId } : entry)))
  notify()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Every agent's entry on the active machine, or null until its first check answers. */
export const readAgentAvailability = (): readonly ProviderUpdateInfo[] | null => snapshots.get(agentAvailabilityScope()) ?? null

/** {@link readAgentAvailability}, followed. */
export function useAgentAvailability(): readonly ProviderUpdateInfo[] | null {
  const current = useSyncExternalStore(subscribe, readAgentAvailability, readAgentAvailability)
  const scope = agentAvailabilityScope()
  useEffect(() => {
    if (!snapshots.has(scope)) void refreshAgentAvailability()
  }, [scope])
  return current
}

/** One agent's entry from a snapshot, if the server reported it. */
export function agentAvailability(
  snapshot: readonly ProviderUpdateInfo[] | null,
  kind: AgentKind,
): ProviderUpdateInfo | undefined {
  return snapshot?.find((entry) => entry.provider === kind)
}

/**
 * The account a new session of the agent gets unless another is chosen, or
 * undefined until the server has answered. "default" is the system login, the
 * only account of a server too old to name one.
 */
export function knownDefaultAccount(snapshot: readonly ProviderUpdateInfo[] | null, kind: AgentKind): string | undefined {
  const info = agentAvailability(snapshot, kind)
  return info && (info.defaultAccountId ?? "default")
}

/** False only when the server has answered and found nothing to run; unknown counts as installed. */
export function isAgentInstalled(snapshot: readonly ProviderUpdateInfo[] | null, kind: AgentKind): boolean {
  return agentAvailability(snapshot, kind)?.installed ?? true
}

/**
 * Whether a task can start with the agent: false only when the server has
 * answered that nothing can run it, or that its account is signed out.
 */
export function isAgentSetUp(snapshot: readonly ProviderUpdateInfo[] | null, kind: AgentKind): boolean {
  const info = agentAvailability(snapshot, kind)
  return isAgentInstalled(snapshot, kind) && (info?.signedIn !== false || knownDefaultAccount(snapshot, kind) !== "default")
}

/** The agents the server says are set up, in display order; none until it has answered. */
export function setUpAgents(snapshot: readonly ProviderUpdateInfo[] | null): AgentKind[] {
  return AGENT_DISPLAY_ORDER.filter((kind) => agentAvailability(snapshot, kind) && isAgentSetUp(snapshot, kind))
}

/** The server has answered, and no agent could take a task. */
export function noAgentSetUp(snapshot: readonly ProviderUpdateInfo[] | null): boolean {
  return snapshot !== null && snapshot.length > 0 && setUpAgents(snapshot).length === 0
}

/** The first of `preferred` that is set up, else any agent that is, else the first of `preferred`. */
export function chooseAgent(
  snapshot: readonly ProviderUpdateInfo[] | null,
  preferred: readonly [AgentKind, ...AgentKind[]],
): AgentKind {
  return preferred.find((kind) => isAgentSetUp(snapshot, kind)) ?? setUpAgents(snapshot)[0] ?? preferred[0]
}

const FIRST_ANSWER_TIMEOUT_MS = 4_000
const FRESH_ANSWER_TIMEOUT_MS = 1_500
/** Someone signs an agent in or out rarely, but then expects the next session to know. */
const MAX_AGE_MS = 60_000

/**
 * What the active machine can run, asked again when the last answer is old:
 * waits a moment for it, then makes do with the one it had; null for none.
 */
export async function loadAgentAvailability(): Promise<readonly ProviderUpdateInfo[] | null> {
  const known = readAgentAvailability()
  const age = Date.now() - (askedAt.get(agentAvailabilityScope()) ?? 0)
  if (known && age < MAX_AGE_MS) return known
  await Promise.race([
    refreshAgentAvailability(),
    new Promise((resolve) => setTimeout(resolve, known ? FRESH_ANSWER_TIMEOUT_MS : FIRST_ANSWER_TIMEOUT_MS)),
  ])
  return readAgentAvailability()
}

/** @internal test-only */
export function _resetAgentAvailabilityForTests(): void {
  snapshots.clear()
  askedAt.clear()
  inFlight.clear()
  listeners.clear()
}
