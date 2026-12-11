import type {
  ScreenAgentActivity,
  ScreenBackend,
  ScreenErrorCode,
  ScreenHostState,
  ScreenMode,
  ScreenPoint,
  ScreenPresence,
  ScreenStateMessage,
} from "../../shared/screen/types"
import { parentMessagePort } from "../lib/desktopNotify"
import { recordTelemetry } from "../telemetry"
import { cleanActorLabel, type ScreenActor } from "./actorHeader"
import { changeScreenMode, screenMode, sharingGeneration } from "./settings"

/** How long an agent counts as present after its last screenshot or input. */
export const AGENT_PRESENCE_MS = 30_000

interface AgentPresence {
  sessionId: string
  name?: string
  device?: string
  since: string
  shotAt: number
  inputAt: number
}

/** Why sharing went off, for the viewers it disconnects. */
export interface ScreenOffNotice {
  code: Extract<ScreenErrorCode, "SCREEN_DISABLED" | "SCREEN_STOPPED">
  message: string
}

/** `notice` comes with the change that turned sharing off. */
type Listener = (state: ScreenHostState, notice?: ScreenOffNotice) => void

const listeners = new Set<Listener>()
const people = new Map<object, ScreenPresence>()
const agents = new Map<string, AgentPresence>()
let activity: ScreenAgentActivity | null = null
let expiryTimer: ReturnType<typeof setTimeout> | null = null
let backend: ScreenBackend | null = null
let now = () => Date.now()

function agentKey(sessionId: string, device: string | undefined): string {
  return device ? `${device}\u0000${sessionId}` : sessionId
}

/** Who the agent is; where it came from stays in `device`, which the views add. */
function agentLabel(agent: AgentPresence): string {
  return agent.name ?? `Agent ${agent.sessionId.slice(0, 8)}`
}

export function screenHostState(): ScreenHostState {
  const at = now()
  const presence: ScreenPresence[] = [...people.values()].map((person) => ({ ...person }))
  for (const agent of agents.values()) {
    presence.push({
      kind: "agent",
      label: agentLabel(agent),
      sessionId: agent.sessionId,
      ...(agent.device ? { device: agent.device } : {}),
      since: agent.since,
      control: at - agent.inputAt < AGENT_PRESENCE_MS,
    })
  }
  return { mode: screenMode(), presence, agentActivity: activity }
}

/** Hear every change of mode, presence or agent activity. */
export function onScreenState(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let notifying = false
/** A change made while listeners were being told, to tell them once they are done. */
let pending: { notice?: ScreenOffNotice } | null = null

/**
 * Tell every listener and the Electron main process. A listener can change
 * the state while it is told (a socket that closes at once, as under Bun,
 * removes its person); that change is told after the current round, with
 * the state as it is then, so nobody is left with an older one.
 */
function notify(notice?: ScreenOffNotice): void {
  if (notifying) {
    pending = { notice: notice ?? pending?.notice }
    return
  }
  notifying = true
  try {
    let round: { notice?: ScreenOffNotice } | null = { notice }
    while (round) {
      pending = null
      const state = screenHostState()
      for (const listener of listeners) {
        try {
          listener(state, round.notice)
        } catch (error) {
          console.error("[screen] state listener failed:", error)
        }
      }
      // The Electron main process shows the desktop indicator from this.
      const message: ScreenStateMessage = { type: "screen-state", state }
      parentMessagePort()?.postMessage(message)
      round = pending
    }
  } finally {
    notifying = false
  }
}

/** The backend the core last reported, for telemetry. */
export function noteScreenBackend(value: ScreenBackend | null | undefined): void {
  if (value) backend = value
}

/** Telemetry for someone starting to watch or drive the screen; a person's waits for the core's hello, which names the backend. */
export function recordScreenStart(actor: "person" | "agent", remote: boolean): void {
  recordTelemetry("screen.started", { actor, remote, backend: backend ?? "unknown" })
}

export function addPerson(key: object, person: Omit<ScreenPresence, "kind" | "since" | "control">): void {
  people.set(key, { kind: "person", ...person, since: new Date(now()).toISOString(), control: false })
  notify()
}

/** The person behind `key` sent input that reached the screen. */
export function markPersonControl(key: object): void {
  const person = people.get(key)
  if (!person || person.control) return
  person.control = true
  notify()
}

export function removePerson(key: object): void {
  if (people.delete(key)) notify()
}

function scheduleExpiry(): void {
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null
  let next = Infinity
  for (const agent of agents.values()) {
    next = Math.min(next, Math.max(agent.shotAt, agent.inputAt) + AGENT_PRESENCE_MS)
    if (agent.inputAt + AGENT_PRESENCE_MS > now()) next = Math.min(next, agent.inputAt + AGENT_PRESENCE_MS)
  }
  if (next === Infinity) return
  expiryTimer = setTimeout(expireAgents, Math.max(0, next - now()))
  expiryTimer.unref?.()
}

function expireAgents(): void {
  expiryTimer = null
  const at = now()
  for (const [key, agent] of agents) {
    if (at - Math.max(agent.shotAt, agent.inputAt) >= AGENT_PRESENCE_MS) agents.delete(key)
  }
  scheduleExpiry()
  notify()
}

export interface AgentInput {
  summary: string
  display?: string
  point?: ScreenPoint
}

/**
 * An agent took a screenshot (`input` absent) or sent input: it counts as
 * present for {@link AGENT_PRESENCE_MS}, and its input becomes the activity
 * the panel captions. `admitted` is what the call started under: one that
 * finished after Stop, even once sharing is on again, is not counted.
 */
export function noteAgent(actor: ScreenActor & { sessionId: string }, admitted: ScreenAdmission, input?: AgentInput): void {
  if (screenMode() === "off" || admitted.generation !== sharingGeneration()) return
  // Input let in before the mode went below control, even if it is back up, counts only as being there.
  const controlling = admitted.controlDrops === controlDrops && screenMode() === "control"
  const key = agentKey(actor.sessionId, actor.device)
  const at = now()
  let agent = agents.get(key)
  if (!agent) {
    agent = { sessionId: actor.sessionId, ...(actor.device ? { device: actor.device } : {}), since: new Date(at).toISOString(), shotAt: 0, inputAt: 0 }
    agents.set(key, agent)
    recordScreenStart("agent", Boolean(actor.device))
  }
  const name = cleanActorLabel(actor.name)
  if (name) agent.name = name
  if (input && controlling) {
    agent.inputAt = at
    activity = {
      sessionId: actor.sessionId,
      summary: input.summary,
      at: new Date(at).toISOString(),
      ...(input.display ? { display: input.display } : {}),
      ...(input.point ? { point: input.point } : {}),
    }
  } else {
    agent.shotAt = at
  }
  scheduleExpiry()
  notify()
}

/**
 * Change the mode. Turning sharing off, which also forgets the agents present,
 * takes effect and is announced at once, and the promise settles with the
 * write; turning it on or up is announced once saved (`changeScreenMode`).
 */
/** Counts the times the mode went below control. */
let controlDrops = 0

/** What a call was let in under: its sharing session, and the control it had. */
export interface ScreenAdmission {
  generation: number
  controlDrops: number
}

/** Taken when a call starts, so what it reports when it ends is judged by then. */
export function screenAdmission(): ScreenAdmission {
  return { generation: sharingGeneration(), controlDrops }
}

/** Below control nobody is controlling; input from before counts only as being there. */
function dropControl(): void {
  controlDrops++
  for (const person of people.values()) person.control = false
  for (const agent of agents.values()) {
    agent.shotAt = Math.max(agent.shotAt, agent.inputAt)
    agent.inputAt = 0
  }
}

export async function setScreenMode(mode: ScreenMode, notice?: ScreenOffNotice): Promise<void> {
  const before = screenMode()
  const written = changeScreenMode(mode)
  if (screenMode() !== "control") dropControl()
  if (mode === "off") {
    // Every viewer is disconnected with this change, so none is present in what it announces.
    people.clear()
    agents.clear()
    activity = null
    scheduleExpiry()
  }
  const announced = mode === "off" || screenMode() !== before
  if (announced) notify(mode === "off" ? notice : undefined)
  try {
    await written
  } finally {
    if (!announced && screenMode() !== before) notify()
  }
}

export function __resetScreenStateForTest(clock?: () => number): void {
  people.clear()
  agents.clear()
  activity = null
  backend = null
  notifying = false
  pending = null
  controlDrops = 0
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null
  now = clock ?? (() => Date.now())
}

export function __expireScreenAgentsForTest(): void {
  expireAgents()
}
