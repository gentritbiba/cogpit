import { homeQueue, type HomePending } from "../home/homeView"
import type { ActiveSessionInfo } from "./types"

export type AttentionReason = "permission" | "question" | "plan" | "deferred" | "prompt"

export interface AttentionItem {
  session: ActiveSessionInfo
  reason: AttentionReason
  count?: number
  since?: string
}

export function attentionBySession(pending: HomePending, sessions: ActiveSessionInfo[], canAct: (session: ActiveSessionInfo) => boolean) {
  const byId = new Map(sessions.filter((session) => !session.archived && canAct(session)).map((s) => [s.sessionId, s]))
  const items = new Map<string, AttentionItem>()
  for (const { sessionId, kind, since } of homeQueue(pending, sessions, (id) => byId.has(id))) {
    const previous = items.get(sessionId)
    if (previous) {
      previous.count = (previous.count ?? 1) + 1
    } else {
      items.set(sessionId, {
        session: byId.get(sessionId)!,
        reason: kind === "elicitation" || kind === "dialog" ? "prompt" : kind,
        since: new Date(since).toISOString(),
      })
    }
  }
  return [...items.values()]
}

/** Short chip label for a working session — the current tool, or the phase. */
export function workingChip(s: ActiveSessionInfo): string {
  switch (s.agentStatus) {
    case "tool_use": return s.agentToolName || "Tool"
    case "thinking": return "Thinking"
    case "processing": return "Processing"
    case "compacting": return "Compacting"
    case "awaiting_agents": return "Agents running"
    default: return "Running"
  }
}
