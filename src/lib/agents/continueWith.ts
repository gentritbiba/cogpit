import { createProvidedSlot } from "@/lib/providedSlot"
import type { SessionView } from "../../../shared/session/sessionDigest"
import { classifyAgentFailure } from "../../../shared/session/agentFailures"
import { getUserMessageImages, getUserMessageText } from "../../../shared/session/parser"
import type { AgentKind } from "../../../shared/session/agent-descriptors"
import { setUpAgents, useAgentAvailability } from "./availability"

/**
 * Carrying the open session's work on with another agent, when its own cannot
 * take it. The app shell registers how, so a notice deep in the timeline can
 * offer it without holding what starts a session.
 */
const slot = createProvidedSlot<(kind: AgentKind) => void>()
export const registerContinueWith = slot.provide

/** The agent the open session's work can carry on with instead of `kind`, and how; null when there is none. */
export function useContinueWith(kind: AgentKind): { kind: AgentKind; start: () => void } | null {
  const availability = useAgentAvailability()
  const run = slot.useProvided()
  const other = setUpAgents(availability).find((candidate) => candidate !== kind)
  return run && other ? { kind: other, start: () => run(other) } : null
}

export interface UnansweredRequest {
  text: string
  images: Array<{ data: string; mediaType: string }>
}

/**
 * The request a session made that no agent has worked on, when every reply in
 * it only said the agent was signed out; null once one did any work.
 */
export function unansweredRequest(session: Pick<SessionView, "turns"> | null): UnansweredRequest | null {
  if (!session || session.turns.length === 0) return null
  const worked = session.turns.some((turn) =>
    turn.toolCalls.length > 0
    || (turn.tokenUsage?.output_tokens ?? 0) > 0
    || turn.assistantText.some((text) => text.trim() && classifyAgentFailure(text).reason !== "not_signed_in"))
  if (worked) return null
  const { userMessage } = session.turns.at(-1)!
  const text = getUserMessageText(userMessage).trim()
  const images = getUserMessageImages(userMessage).map(({ source }) => ({ data: source.data, mediaType: source.media_type }))
  return text || images.length > 0 ? { text, images } : null
}
