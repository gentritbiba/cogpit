import { AsyncLocalStorage } from "node:async_hooks"
import type { IncomingMessage } from "node:http"
import { canonicalSessionId } from "../../shared/session/agent-descriptors"
import type { AgentRuntime, SendOutcome } from "../agents/runtimeTypes"
import { connectionsDirectory, type ConnectionPerson } from "./directory"

/**
 * Who each session's running turn is for: everyone who wrote in it. Follow-up
 * work the agent does by itself stays theirs, and so do its sub-agents. Kept in
 * memory only: agents do not outlive the server.
 */

interface TurnActors {
  readonly userIds: ReadonlySet<string>
  /** Someone without an account, such as a share guest, wrote in it too. */
  readonly stranger: boolean
  /** Tells one turn from the next, whoever they are for. */
  readonly turn: number
}

const NOBODY: TurnActors = { userIds: new Set(), stranger: false, turn: 0 }
const turns = new Map<string, TurnActors>()
/** Prompts being handed to each session's agent, whose turn does not show yet. */
const handing = new Map<string, number>()
let lastTurn = 0
const callers = new AsyncLocalStorage<ConnectionPerson | null>()

type ActivityOf = Pick<AgentRuntime, "activity">

/** Finds the runtime of a session a prompt is handed to without one; set as connections open. */
let runtimeLookup: (sessionId: string) => ActivityOf | null = () => null

export function useSessionRuntimes(lookup: (sessionId: string) => ActivityOf | null): void {
  runtimeLookup = lookup
}

/** The runtime holding the session, or the one it was recorded with. */
export function sessionRuntime(sessionId: string): ActivityOf | null {
  return runtimeLookup(sessionId)
}

/** Whom the request acts for, as the running edition knows them. */
function callerOf(req: IncomingMessage): ConnectionPerson | null {
  return connectionsDirectory().caller(req)
}

function keyOf(sessionId: string): string {
  return canonicalSessionId(sessionId) ?? sessionId
}

function only(caller: ConnectionPerson | null): TurnActors {
  lastTurn += 1
  return { userIds: new Set(caller ? [caller.userId] : []), stranger: caller === null, turn: lastTurn }
}

function joined(turn: TurnActors, caller: ConnectionPerson | null): TurnActors {
  return { ...turn, userIds: new Set([...turn.userIds, ...(caller ? [caller.userId] : [])]), stranger: turn.stranger || caller === null }
}

/** The session's turn, unlike any before or after it. */
export function turnOf(sessionId: string): number {
  return (turns.get(keyOf(sessionId)) ?? NOBODY).turn
}

/** Whether the turn is, at this moment, for someone Cogpit knows and nobody else than `allowed` lets in. */
export function isOnlyFor(sessionId: string, allowed: (userId: string) => boolean): boolean {
  const { userIds, stranger } = turns.get(keyOf(sessionId)) ?? NOBODY
  return !stranger && userIds.size > 0 && [...userIds].every(allowed)
}

/** Whether a prompt is being handed over, so its agent may be listing its tools before its turn shows. */
export function isStarting(sessionId: string): boolean {
  return (handing.get(keyOf(sessionId)) ?? 0) > 0
}

async function whileHanding<T>(key: string, work: () => Promise<T>): Promise<T> {
  handing.set(key, (handing.get(key) ?? 0) + 1)
  try {
    return await work()
  } finally {
    const left = (handing.get(key) ?? 1) - 1
    if (left > 0) handing.set(key, left)
    else handing.delete(key)
  }
}

/** Who the agent being launched or sent to right now is launched for. */
export function launchCaller(): ConnectionPerson | null {
  return callers.getStore() ?? null
}

/** Start a session for the caller: its first turn is theirs. */
export function startingTurn<T>(req: IncomingMessage, start: (onSessionId: (sessionId: string) => void) => Promise<T>): Promise<T> {
  const caller = callerOf(req)
  return callers.run(caller, async () => {
    let started = (): void => {}
    const over = new Promise<void>((resolve) => { started = resolve })
    try {
      return await start((sessionId) => {
        turns.set(keyOf(sessionId), only(caller))
        void whileHanding(keyOf(sessionId), () => over)
      })
    } finally {
      started()
    }
  })
}

/** Whether the session's last turn, or an agent it started, is still at work. One that cannot say counts as working. */
function isWorking(runtime: ActivityOf | null, sessionId: string): boolean {
  if (!runtime) return false
  try {
    const { running, agentsRunning } = runtime.activity(sessionId)
    return running || agentsRunning
  } catch {
    return true
  }
}

/**
 * Hand the caller's prompt to a session. Until the agent says it opened a turn
 * for it, the caller only joins whoever the last turn was for: a turn that
 * seemed over may still be running, and must not become theirs alone. The
 * next turn is theirs once it opens and nothing of the last one is at work.
 */
export async function handingTurn<T>(
  req: IncomingMessage,
  runtime: ActivityOf | null,
  sessionId: string,
  deliver: () => Promise<T>,
  deliveryOf: (result: T) => SendOutcome["delivery"],
): Promise<T> {
  const caller = callerOf(req)
  const key = keyOf(sessionId)
  const before = turns.get(key) ?? NOBODY
  const working = isWorking(runtime, sessionId)
  const during = joined(before, caller)
  turns.set(key, during)
  const settle = (turn: TurnActors) => {
    if (turns.get(key) === during) turns.set(key, turn)
  }
  try {
    const result = await whileHanding(key, () => callers.run(caller, deliver))
    const delivery = deliveryOf(result)
    if (delivery === "busy") settle(before)
    else if (delivery === "started" && !working) settle(only(caller))
    return result
  } catch (error) {
    settle(before)
    throw error
  }
}

/** An answer to the agent's question, or a decision on its request for a tool or a plan, with any feedback written into it. */
export type TurnAnswer = "question" | { readonly feedback?: unknown }

/**
 * The caller answers the session's running turn. Called once the request they
 * answer is known to wait for them, and before the answer reaches the agent,
 * which may act on it at once. Answering a question joins them to the turn,
 * and so does any decision someone without an account makes: a guest who
 * approves a tool steers the work. A person's decision joins them only with
 * feedback, words of theirs the agent reads. Call what this returns when the
 * agent refused the answer after all: nothing then changes.
 */
export function answeringTurn(req: IncomingMessage, sessionId: string, answer: TurnAnswer): () => void {
  const key = keyOf(sessionId)
  const caller = callerOf(req)
  const feedback = answer !== "question" && typeof answer.feedback === "string" && answer.feedback !== ""
  if (answer !== "question" && caller !== null && !feedback) return () => {}
  const before = turns.get(key)
  const during = joined(before ?? NOBODY, caller)
  turns.set(key, during)
  return () => {
    if (turns.get(key) !== during) return
    if (before) turns.set(key, before)
    else turns.delete(key)
  }
}

export type Actors =
  | { who: "people"; people: ConnectionPerson[] }
  /** No prompt since the server started. */
  | { who: "unknown" }
  /** Someone without an account wrote in the turn. */
  | { who: "guest" }
  /** Someone who asked has lost their account or their access since. */
  | { who: "gone" }

/** Who the session's running turn is for, as they stand now. */
export async function actorsOf(sessionId: string): Promise<Actors> {
  const turn = turns.get(keyOf(sessionId)) ?? NOBODY
  if (turn.stranger) return { who: "guest" }
  if (turn.userIds.size === 0) return { who: "unknown" }
  const directory = connectionsDirectory()
  const people: ConnectionPerson[] = []
  for (const userId of turn.userIds) {
    const person = directory.person(userId)
    if (!person || !await directory.mayWrite(person, sessionId)) return { who: "gone" }
    people.push(person)
  }
  return { who: "people", people }
}

export function forgetTurn(sessionId: string): void {
  turns.delete(keyOf(sessionId))
}

export function __resetActorsForTest(): void {
  turns.clear()
  handing.clear()
}
