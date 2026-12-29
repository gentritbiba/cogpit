import {
  allRuntimes as defaultAllRuntimes,
  resolveSessionAgent as defaultResolveSessionAgent,
  runtimeFor as defaultRuntimeFor,
  type AgentRuntime,
  type ResolvedSessionAgent,
} from "../agents/runtimes"
import { isQuestionUnanswered, isUserQuestionAnswers } from "../agents/runtimeTypes"
import type { AgentKind } from "../../shared/session/agent-descriptors"
import { sendJson, type UseFn, withJsonBody } from "../http"
import { answeringTurn } from "../connections/actors"
import { authorizeSession, reportSessionEvent, sendTurn, type ActivitySessionRef } from "../edition"
import { ACCOUNT_CHANGED, accountChanged } from "../lib/expectedAccount"
import { ErrorCodes, RouteError, sendError } from "../lib/routeError"
import { sendAgentError } from "./agentErrors"
import { visibleBySession } from "./visibleBySession"
import { fingerprint } from "../orchestration/store"
import { orchestrationStore } from "../orchestration/storage"
import { admitSessionCommand, commandScope } from "../lib/durableSend"

/** Test seam: the registry lookups this module resolves sessions through. */
export interface QuestionRuntimes {
  allRuntimes(): readonly AgentRuntime[]
  runtimeFor(kind: AgentKind, instanceId?: string): AgentRuntime
  resolveSessionAgent(sessionId: string): Promise<ResolvedSessionAgent>
}

const DEFAULT_RUNTIMES: QuestionRuntimes = {
  allRuntimes: defaultAllRuntimes,
  runtimeFor: defaultRuntimeFor,
  resolveSessionAgent: defaultResolveSessionAgent,
}

/** How long an answer is remembered; longer than a browser goes on repeating it. */
const ANSWER_MEMORY_MS = 15 * 60_000

export function registerAskUserRoutes(
  use: UseFn,
  runtimes: QuestionRuntimes = DEFAULT_RUNTIMES,
) {
  /**
   * What the agent made of each answer, by command. A running turn keeps no
   * receipt, and may ask its next question before an answer is repeated, which
   * must not answer that one too.
   */
  const given = new Map<string, { at: number; answer: string; outcome: ReturnType<AgentRuntime["answerQuestion"]> }>()
  const giveOnce = (key: string, answer: string, give: () => ReturnType<AgentRuntime["answerQuestion"]>) => {
    const now = Date.now()
    for (const [old, { at }] of given) if (now - at > ANSWER_MEMORY_MS) given.delete(old)
    const outcome = give()
    given.set(key, { at: now, answer, outcome })
    return outcome
  }

  /**
   * GET /api/user-questions — every question currently blocking a session the
   * caller may see, grouped by session.
   *
   * Runtimes distinguish durable async input from process-bound RPC input.
   */
  use("/api/user-questions", async (req, res, next) => {
    if (req.method !== "GET") {
      next()
      return
    }
    const questions = runtimes.allRuntimes().flatMap((runtime) => runtime.listPendingQuestions())
    sendJson(res, 200, { bySession: await visibleBySession(req, questions) })
  })

  use("/api/ask-user-answer", (req, res, next) => {
    if (req.method !== "POST") {
      next()
      return
    }

    withJsonBody<{
      sessionId?: unknown
      toolUseId?: unknown
      answers?: unknown
      unanswered?: unknown
      commandId?: unknown
      repeated?: unknown
    }>(req, res, async ({ sessionId, toolUseId, answers, unanswered, commandId, repeated }) => {
      const receivedAt = Date.now()
      if (!sessionId || typeof sessionId !== "string") {
        sendJson(res, 400, { error: "sessionId is required" })
        return
      }
      if (!toolUseId || typeof toolUseId !== "string") {
        sendJson(res, 400, { error: "toolUseId is required" })
        return
      }
      if (answers === undefined || answers === null) {
        sendJson(res, 400, { error: "answers is required" })
        return
      }
      if (!isUserQuestionAnswers(answers)) {
        sendJson(res, 400, { error: "answers must be a string, a list of strings or an object of strings" })
        return
      }
      if (unanswered !== undefined && !isQuestionUnanswered(unanswered)) {
        sendJson(res, 400, { error: "unanswered must be 'skipped' or 'replied_in_chat'" })
        return
      }
      if (commandId !== undefined && typeof commandId !== "string") {
        sendJson(res, 400, { error: "commandId must be a string" })
        return
      }

      if (accountChanged(req)) return sendError(res, ACCOUNT_CHANGED)

      const authorized = await authorizeSession(req, res, { sessionId }, "interact")
      if (authorized === null) return

      // Dispatch on the session's agent. The old test for "is this Copilot?"
      // was "is it absent from the Claude session map", which sent every Codex
      // session down the Copilot path to collect a misleading error.
      const { kind, filePath, instanceId } = await runtimes.resolveSessionAgent(sessionId)
      const runtime = runtimes.runtimeFor(kind, instanceId)
      if (unanswered !== undefined && !runtime.descriptor.capabilities.skipQuestions) {
        sendJson(res, 400, { error: `${runtime.descriptor.displayName} questions can only be answered` })
        return
      }
      const session: ActivitySessionRef = { sessionId: authorized.sessionId, agent: kind }
      let refused = (): void => {}
      try {
        const old = typeof commandId === "string" ? orchestrationStore().command(commandScope(req), commandId) : null
        if (old) {
          if (old.receipt.sessionId !== sessionId || old.payload.questionId !== toolUseId || fingerprint(old.payload.answerInput) !== fingerprint(answers)) return sendJson(res, 409, { error: "commandId was reused with another answer" })
          return sendJson(res, 202, { ok: true, receipt: old.receipt })
        }
        const give = () => runtime.answerQuestion(sessionId, toolUseId, answers, unanswered)
        const key = typeof commandId === "string" ? `${commandScope(req)}\n${commandId}` : null
        const answer = fingerprint([sessionId, toolUseId, answers, unanswered ?? null])
        const earlier = key === null ? undefined : given.get(key)
        if (earlier && earlier.answer !== answer) return sendJson(res, 409, { error: "commandId was reused with another answer" })
        // Its first attempt never arrived, so the agent may be asking something else by now.
        if (repeated === true && !earlier && !runtime.listPendingQuestions(sessionId).some((question) => question.toolUseId === toolUseId)) {
          sendJson(res, 404, { error: "Question not found or already answered" })
          return
        }
        // In the turn before the agent can act on the answer, and out again if it never took it.
        if (!earlier) refused = answeringTurn(req, authorized.sessionId, "question")
        const accepted = await (earlier?.outcome ?? (key === null ? give() : giveOnce(key, answer, give)))
        if (!accepted) {
          refused()
          sendJson(res, 404, { error: "Question not found or already answered" })
          return
        }
        if (accepted.message === null) {
          if (!earlier) reportSessionEvent(req, "session.answer", session, { toolUseId, answers, ...(unanswered && { unanswered }) })
        } else {
          if (commandId !== undefined) {
            const receipt = await admitSessionCommand({ sessionId, commandId, request: { ...accepted.message, filePath }, req, runtime, answer: accepted, answerInput: answers })
            sendJson(res, 202, { ok: true, receipt })
            return
          }
          // A message may start a turn, so it goes to the agent as a send: the turn is the answerer's.
          const outcome = await sendTurn(req, runtime, sessionId, { ...accepted.message, filePath }, { receivedAt, route: "answer", session, toolUseId })
          if (outcome.delivery === "busy") {
            refused()
            sendError(res, new RouteError(409, ErrorCodes.CONFLICT, "Session is busy; the question is still waiting for an answer"))
            return
          }
          accepted.onDelivered?.()
        }
        sendJson(res, 200, { ok: true })
      } catch (error) {
        refused()
        sendAgentError(res, error, "Failed to answer the question")
      }
    })
  })
}
