/**
 * Answering a blocked AskUserQuestion call, shared by the timeline form, the
 * composer bar, and the Mission Control grid.
 *
 * Answers use exact question text as keys. A multi-select answer is one
 * comma-space-joined string. Durable delivery keeps a stable receipt ID across retries.
 */

import { jsonFetch } from "@/lib/auth"
import { readError } from "@/lib/httpJson"
import { answerShareQuestion } from "@/lib/shareApi"
import type { QuestionUnanswered, UserQuestionAnswers } from "../../shared/contracts/pendingInput"
import { isSharedPath } from "@/lib/sharePath"
import { deliverCommand, type DeliveryOptions } from "./commandDelivery"
import { pinActiveDevice } from "./device"

/** How long an answer waits for the connection where nothing says that it waits. */
const QUIET_PATIENCE_MS = 15_000

/** Answers keyed by the exact question text the agent asked. */
export type UserQuestionAnswerMap = Record<string, string>

/** `AskUserAnswerForm` splits stored answers back apart on this exact separator. */
export function joinMultiSelect(labels: Iterable<string>): string {
  return [...labels].join(", ")
}

export interface AnswerResult {
  ok: boolean
  /**
   * True when the server no longer knows about this question, so its answer
   * may go as a message instead. Never when an attempt before may have
   * answered it, nor when the browser has moved to another machine or account.
   */
  gone: boolean
  /** Why the server refused the answer, when it said. */
  error?: string
}

/** Resolves rather than throwing so each caller can choose its own fallback. */
export async function postAnswer(url: string, body: unknown): Promise<AnswerResult> {
  try {
    const res = await jsonFetch(url, body)
    if (res.ok) return { ok: true, gone: false }
    if (res.status === 404) return { ok: false, gone: true }
    const error = await readError(res, "")
    return { ok: false, gone: false, ...(error && { error }) }
  } catch {
    return { ok: false, gone: false }
  }
}

/**
 * Answer a blocked question. With `unanswered`, the agent is told the user
 * skipped it, or sent `answers` as a chat message instead of answering; only
 * an agent with `capabilities.skipQuestions` takes that. With `wait`, for a
 * caller that shows it and can cancel it, the answer waits for a lost
 * connection as long as a message does.
 */
export function submitUserQuestionAnswers(
  sessionId: string,
  toolUseId: string,
  answers: UserQuestionAnswers,
  unanswered?: QuestionUnanswered,
  wait?: Required<Pick<DeliveryOptions, "signal" | "onWaiting">>,
): Promise<AnswerResult> {
  // A share guest reaches the same handler through the token-scoped namespace,
  // where the session comes from the cookie. Routed here rather than at each
  // call site because the timeline form and the composer both import this
  // directly, and a missed one would silently 403 and swallow the answer.
  if (isSharedPath(window.location.pathname)) {
    return answerShareQuestion(toolUseId, answers, unanswered)
  }
  const pin = pinActiveDevice()
  let repeated = false
  return deliverCommand("/api/ask-user-answer", { sessionId, toolUseId, answers, ...(unanswered && { unanswered }) }, {
    pin,
    signal: wait?.signal,
    deadline: wait ? undefined : Date.now() + QUIET_PATIENCE_MS,
    onWaiting: (waiting) => { repeated = true; wait?.onWaiting(waiting) },
  }).then((res) => ({ ok: res.ok, gone: res.status === 404 && !repeated && pin.current() }), () => ({ ok: false, gone: false }))
}
