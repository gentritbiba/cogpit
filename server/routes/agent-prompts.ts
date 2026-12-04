import type { IncomingMessage, ServerResponse } from "node:http"
import {
  resolveUserDialog,
  getSDKUserDialogs,
  listAgentPromptSessionIds,
  normalizeElicitationContent,
} from "../sdk-session"
import { answerElicitation, listPendingElicitations } from "../agents/elicitations"
import { answerHostPrompt, listHostPrompts } from "../agents/hostPrompts"
import { sendJson, type UseFn, withJsonBody } from "../http"
import { resolveSessionAgent, runtimeForSession } from "../agents/runtimes"
import { answeringTurn } from "../connections/actors"
import { authorizeSession, reportSessionEvent, type ActivityData } from "../edition"
import type {
  ElicitationAction,
  ElicitationContent,
  UserDialogChoice,
} from "../../shared/contracts/agentPrompts"
import { sendAgentError } from "./agentErrors"
import { visibleBySession } from "./visibleBySession"

const ELICITATION_ACTIONS = new Set<ElicitationAction>(["accept", "decline", "cancel"])
const DIALOG_CHOICES = new Set<UserDialogChoice>(["retry_fallback", "edit_prompt", "cancelled"])

/** The prompt an answer is for. */
interface PromptTarget {
  sessionId: string
  requestId: string
}

/** The prompt a body names; null after answering 400. */
function promptTarget(res: ServerResponse, body: { sessionId?: unknown; requestId?: unknown }): PromptTarget | null {
  const { sessionId, requestId } = body
  if (!sessionId || typeof sessionId !== "string") {
    sendJson(res, 400, { error: "sessionId is required" })
    return null
  }
  if (!requestId || typeof requestId !== "string") {
    sendJson(res, 400, { error: "requestId is required" })
    return null
  }
  return { sessionId, requestId }
}

/**
 * Answer a prompt blocking a session once the caller may interact with it, and
 * report the answer. `resolve` reports whether the prompt was still waiting;
 * one of the server's own (`resolveOwn`) waits whether or not an agent is live.
 */
async function answerPrompt(
  req: IncomingMessage,
  res: ServerResponse,
  { sessionId, requestId }: PromptTarget,
  resolve: (sessionId: string, requestId: string) => Promise<boolean>,
  notFound: string,
  answer: ActivityData,
  resolveOwn: (sessionId: string, requestId: string) => boolean = () => false,
): Promise<void> {
  const authorized = await authorizeSession(req, res, { sessionId }, "interact")
  if (authorized === null) return
  const runtime = runtimeForSession(sessionId)
  // In the turn before the agent can act on the answer, and out again if it was not theirs to give or no longer waited.
  const refused = answeringTurn(req, authorized.sessionId, "question")
  try {
    if (!resolveOwn(sessionId, requestId)) {
      if (!runtime) {
        refused()
        sendJson(res, 404, { error: "Session not found or not live" })
        return
      }
      if (!await resolve(sessionId, requestId)) {
        refused()
        sendJson(res, 404, { error: notFound })
        return
      }
    }
  } catch (error) {
    refused()
    sendAgentError(res, error, "Failed to answer the prompt")
    return
  }
  const agent = runtime?.kind ?? (await resolveSessionAgent(sessionId)).kind
  reportSessionEvent(req, "session.answer", { sessionId: authorized.sessionId, agent }, { requestId, ...answer })
  sendJson(res, 200, { ok: true })
}

export function registerAgentPromptRoutes(use: UseFn) {
  /**
   * GET /api/agent-prompts — everything blocking a session the caller may see
   * that is not a tool call: MCP elicitations and CLI user dialogs, grouped by
   * session. `sessionId` narrows it to one.
   *
   * One endpoint for both because the dashboard polls them on the same tick,
   * and both are read from the live resolver maps rather than from transcripts:
   * neither ever reaches a JSONL, and being listed here proves the prompt is
   * still answerable rather than a leftover from a dead worker.
   */
  use("/api/agent-prompts", async (req, res, next) => {
    if (req.method !== "GET") {
      next()
      return
    }
    const only = new URL(req.url || "/", "http://localhost").searchParams.get("sessionId")
    const asked = (sessionId: string) => only === null || sessionId === only
    sendJson(res, 200, {
      elicitationsBySession: await visibleBySession(req, [...listPendingElicitations(only), ...listHostPrompts(req, only)]),
      dialogsBySession: await visibleBySession(req, listAgentPromptSessionIds().filter(asked).flatMap((sessionId) => getSDKUserDialogs(sessionId))),
    })
  })

  use("/api/elicitation-answer", (req, res, next) => {
    if (req.method !== "POST") {
      next()
      return
    }

    withJsonBody<{
      sessionId?: unknown
      requestId?: unknown
      action?: unknown
      content?: unknown
    }>(req, res, async (parsed) => {
      const target = promptTarget(res, parsed)
      if (!target) return
      const { action, content } = parsed
      if (typeof action !== "string" || !ELICITATION_ACTIONS.has(action as ElicitationAction)) {
        sendJson(res, 400, { error: "action must be accept, decline or cancel" })
        return
      }

      let parsedContent: ElicitationContent | undefined
      if (content !== undefined && content !== null) {
        const normalized = normalizeElicitationContent(content)
        if (!normalized) {
          sendJson(res, 400, {
            error: "content must be an object of strings, numbers, booleans or string arrays",
          })
          return
        }
        parsedContent = normalized
      }

      const answer = {
        action: action as ElicitationAction,
        ...(parsedContent ? { content: parsedContent } : {}),
      }
      await answerPrompt(
        req,
        res,
        target,
        (sessionId, requestId) => answerElicitation(sessionId, requestId, answer),
        "Elicitation not found or already answered",
        answer,
        (sessionId, requestId) => answerHostPrompt(req, sessionId, requestId, answer),
      )
    })
  })

  use("/api/user-dialog-answer", (req, res, next) => {
    if (req.method !== "POST") {
      next()
      return
    }

    withJsonBody<{
      sessionId?: unknown
      requestId?: unknown
      choice?: unknown
    }>(req, res, async (parsed) => {
      const target = promptTarget(res, parsed)
      if (!target) return
      const { choice } = parsed
      if (typeof choice !== "string" || !DIALOG_CHOICES.has(choice as UserDialogChoice)) {
        sendJson(res, 400, { error: "choice must be retry_fallback, edit_prompt or cancelled" })
        return
      }

      await answerPrompt(
        req,
        res,
        target,
        async (sessionId, requestId) => resolveUserDialog(sessionId, requestId, choice as UserDialogChoice).found,
        "Dialog not found or already answered",
        { choice },
      )
    })
  })
}
