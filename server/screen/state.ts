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
import { changeScreenMode, screenMode, sharingGeneration } from "./settings"

/** How long an agent counts as present after its last screenshot or input. */
export const AGENT_PRESENCE_MS = 30_000

export interface ScreenActor {
  sessionId?: string
  /** The session's title where the caller knows it, for the label only. */
  name?: string
  /** The device the actor came from, when it came through the hub. */
  device?: string
}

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

const MAX_AGENT_NAME = 80

/**
 * A session title from any caller, another machine's included, made fit to
 * show: one line, no control or text-direction characters, at most 80
 * characters. Anything else, or nothing left, is no name.
 */
export function cleanAgentName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const chars = [...value
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()]
  if (chars.length === 0) return undefined
  return chars.length > MAX_AGENT_NAME ? `${chars.slice(0, MAX_AGENT_NAME - 1).join("").trimEnd()}…` : chars.join("")
}

function agentLabel(agent: AgentPresence): string {
  const name = agent.name ?? `Agent ${agent.sessionId.slice(0, 8)}`
  return agent.device ? `${name} on ${agent.device}` : name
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

function notify(notice?: ScreenOffNotice): void {
  const state = screenHostState()
  for (const listener of listeners) {
    try {
      listener(state, notice)
    } catch (error) {
      console.error("[screen] state listener failed:", error)
    }
  }
  // The Electron main process shows the desktop indicator from this.
  const message: ScreenStateMessage = { type: "screen-state", state }
  parentMessagePort()?.postMessage(message)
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
 * the panel captions. `admitted` is the sharing session the call started in:
 * one that finished after Stop, even once sharing is on again, is not counted.
 */
export function noteAgent(actor: ScreenActor & { sessionId: string }, admitted: number, input?: AgentInput): void {
  if (screenMode() === "off" || admitted !== sharingGeneration()) return
  const key = agentKey(actor.sessionId, actor.device)
  const at = now()
  let agent = agents.get(key)
  if (!agent) {
    agent = { sessionId: actor.sessionId, ...(actor.device ? { device: actor.device } : {}), since: new Date(at).toISOString(), shotAt: 0, inputAt: 0 }
    agents.set(key, agent)
    recordScreenStart("agent", Boolean(actor.device))
  }
  const name = cleanAgentName(actor.name)
  if (name) agent.name = name
  if (input) {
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
export async function setScreenMode(mode: ScreenMode, notice?: ScreenOffNotice): Promise<void> {
  const before = screenMode()
  const written = changeScreenMode(mode)
  if (mode === "off") {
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
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null
  now = clock ?? (() => Date.now())
}

export function __expireScreenAgentsForTest(): void {
  expireAgents()
}
