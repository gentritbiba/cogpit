import { randomUUID } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type {
  ElicitationAction,
  ElicitationContent,
  MissionControlElicitation,
} from "../../shared/contracts/agentPrompts"
import { AgentRuntimeError } from "./runtimeTypes"

/**
 * Prompts this server raises on a session itself, beside the ones its agent
 * relays. They travel and are answered like an agent's elicitations, so every
 * client already shows them, and each names who alone can answer it.
 */

export interface HostPromptAnswer {
  action: ElicitationAction
  content?: ElicitationContent
}

export interface HostPrompt extends Omit<MissionControlElicitation, "requestId" | "askedAt" | "waitingFor"> {
  /** Who alone may see its link and answer it, and whom others are told they wait for. */
  answerableBy: { allows(req: IncomingMessage): boolean; label: string }
}

interface PendingPrompt {
  prompt: HostPrompt
  listed: MissionControlElicitation
  settle(answer: HostPromptAnswer): void
}

const pending = new Map<string, PendingPrompt>()

/** Raise `prompt` until it is answered. An aborted `signal` takes it down as cancelled. */
export function raiseHostPrompt(prompt: HostPrompt, signal: AbortSignal): Promise<HostPromptAnswer> {
  const { answerableBy: _answerableBy, ...shown } = prompt
  const requestId = `host-${randomUUID()}`
  return new Promise((resolve) => {
    const settle = (answer: HostPromptAnswer) => {
      if (!pending.delete(requestId)) return
      signal.removeEventListener("abort", cancel)
      resolve(answer)
    }
    const cancel = () => settle({ action: "cancel" })
    pending.set(requestId, { prompt, listed: { ...shown, requestId, askedAt: Date.now() }, settle })
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel)
  })
}

/** Every raised prompt, or one session's, as `req` may see it: one they cannot answer says whom it waits for and withholds its link. */
export function listHostPrompts(req: IncomingMessage, sessionId: string | null = null): MissionControlElicitation[] {
  const asked = [...pending.values()].filter(({ listed }) => sessionId === null || listed.sessionId === sessionId)
  return asked.map(({ prompt, listed }) => {
    const { answerableBy } = prompt
    if (answerableBy.allows(req)) return listed
    const { url: _url, ...withoutLink } = listed
    return { ...withoutLink, waitingFor: answerableBy.label }
  })
}

/** False when it is not raised any more. Throws for a caller who may not answer it. */
export function answerHostPrompt(req: IncomingMessage, sessionId: string, requestId: string, answer: HostPromptAnswer): boolean {
  const found = pending.get(requestId)
  if (!found || found.listed.sessionId !== sessionId) return false
  const { answerableBy } = found.prompt
  if (!answerableBy.allows(req)) {
    throw new AgentRuntimeError(403, "FORBIDDEN", `Only ${answerableBy.label} can answer this`)
  }
  found.settle(answer)
  return true
}

export function __resetHostPromptsForTest(): void {
  pending.clear()
}
