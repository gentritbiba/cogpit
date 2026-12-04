import { runtimeFor, runtimeForSession } from "../agents/runtimes"
import type { AgentRuntime } from "../agents/runtimeTypes"
import { connectionsDirectory } from "./directory"

/** The runtime that has the session, or the one it was recorded with: an agent's own agents outlast its turn. */
export function runtimeOf(sessionId: string): AgentRuntime | null {
  try {
    const recorded = connectionsDirectory().session(sessionId)?.agent
    return runtimeForSession(sessionId) ?? (recorded ? runtimeFor(recorded) : null)
  } catch {
    // Two accounts' agents hold the same id: neither can be told apart.
    return null
  }
}

/** Whether a turn of the session, or an agent it started, is at work. */
export function isAtWork(sessionId: string): boolean {
  const activity = runtimeOf(sessionId)?.activity(sessionId)
  return activity !== undefined && (activity.running || activity.agentsRunning)
}
