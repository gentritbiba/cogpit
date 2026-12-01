/**
 * Everything blocking a session on a human: permission requests
 * (`GET /api/permissions`), AskUserQuestion calls (`GET /api/user-questions`,
 * which strand a session even under bypassPermissions), and the prompts that
 * never reach a transcript at all — MCP elicitations and CLI user dialogs
 * (`GET /api/agent-prompts`).
 *
 * One context so the sidebar strip, the header badge and the
 * Mission Control grid cannot drift by each unioning the sets by hand. Every
 * endpoint reads in-memory registries only (no filesystem, no `ps`), so polling
 * them on one tick is cheap and all lists come from the same instant.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { toast } from "sonner"
import { authFetch } from "@/lib/auth"
import { listUrl, useSessionListFilter } from "@/lib/sessionListFilter"
import { useAppGate } from "@/hooks/useCurrentUser"
import { respondToPermission, type PermissionDecision } from "@/lib/permissionApi"
import { submitUserQuestionAnswers, type AnswerResult } from "@/lib/askUserApi"
import type { QuestionUnanswered, UserQuestionAnswers } from "../../shared/contracts/pendingInput"
import {
  submitElicitationAnswer,
  submitUserDialogChoice,
  type ElicitationAnswer,
} from "@/lib/agentPromptsApi"
import type {
  MissionControlPermission,
  MissionControlQuestion,
  UserQuestionsResponse,
} from "../../shared/contracts/missionControl"
import type {
  AgentPromptsResponse,
  MissionControlElicitation,
  MissionControlUserDialog,
  UserDialogChoice,
} from "../../shared/contracts/agentPrompts"

const POLL_INTERVAL = 3_000

export interface PendingHumanInput {
  permissionsBySession: Map<string, MissionControlPermission[]>
  questionsBySession: Map<string, MissionControlQuestion[]>
  elicitationsBySession: Map<string, MissionControlElicitation[]>
  dialogsBySession: Map<string, MissionControlUserDialog[]>
  /** Sessions blocked on a permission. */
  awaitingPermission: Set<string>
  /** Sessions blocked on a question. */
  awaitingQuestion: Set<string>
  /** Sessions blocked on an MCP elicitation the user may answer. */
  awaitingElicitation: Set<string>
  /** Sessions blocked on a CLI dialog. */
  awaitingDialog: Set<string>
  /** Copilot sessions waiting for their plan to be reviewed in the session. */
  awaitingPlan: Set<string>
  /** Request ids and tool-use ids currently being answered. */
  responding: Set<string>
  respond: (
    sessionId: string,
    requestId: string,
    behavior: PermissionDecision,
  ) => Promise<void>
  answerQuestion: (
    sessionId: string,
    toolUseId: string,
    answers: UserQuestionAnswers,
    unanswered?: QuestionUnanswered,
  ) => Promise<AnswerResult>
  answerElicitation: (
    sessionId: string,
    requestId: string,
    answer: ElicitationAnswer,
  ) => Promise<AnswerResult>
  answerDialog: (
    sessionId: string,
    requestId: string,
    choice: UserDialogChoice,
  ) => Promise<AnswerResult>
  refresh: () => void
}

const PendingHumanInputContext = createContext<PendingHumanInput | null>(null)

/** One endpoint's raw body; undefined when the read failed. */
async function readBody(url: string): Promise<string | undefined> {
  try {
    const res = await authFetch(url)
    return res.ok ? await res.text() : undefined
  } catch {
    return undefined
  }
}

/** The last body applied from one endpoint, and the earliest read that may still change it. */
interface AppliedBody {
  text: string
  turn: number
}

const NOTHING_APPLIED: AppliedBody = { text: "", turn: 0 }

/**
 * A body about to be applied, parsed, when it differs from the last one
 * applied from *that* endpoint — a shared dedupe key would let a stable
 * permissions payload suppress a changed questions payload. An unchanged,
 * failed, overtaken or unparseable read yields undefined, leaving the previous
 * list standing: a stale blocker beats dropping one the user must still answer.
 */
function changedBody<T>(text: string | undefined, turn: number, applied: RefObject<AppliedBody>): T | undefined {
  if (text === undefined || turn < applied.current.turn) return undefined
  if (text === applied.current.text) {
    applied.current = { text, turn }
    return undefined
  }
  try {
    const body = JSON.parse(text) as T
    applied.current = { text, turn }
    return body
  } catch {
    return undefined
  }
}

/** Drop empty and malformed session entries so `.keys()` is the blocked set. */
function toMap<T>(bySession: Record<string, T[]> | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const [sessionId, items] of Object.entries(bySession ?? {})) {
    if (Array.isArray(items) && items.length > 0) map.set(sessionId, items)
  }
  return map
}

/** Drop the answered item, forgetting the session once nothing is left on it. */
function drop<T>(
  bySession: Map<string, T[]>,
  sessionId: string,
  answered: (item: T) => boolean,
): Map<string, T[]> {
  const next = new Map(bySession)
  const remaining = (next.get(sessionId) ?? []).filter((item) => !answered(item))
  if (remaining.length > 0) next.set(sessionId, remaining)
  else next.delete(sessionId)
  return next
}

export function PendingHumanInputProvider({ children }: { children: ReactNode }) {
  const [permissionsBySession, setPermissionsBySession] =
    useState<Map<string, MissionControlPermission[]>>(new Map())
  const [questionsBySession, setQuestionsBySession] =
    useState<Map<string, MissionControlQuestion[]>>(new Map())
  const [elicitationsBySession, setElicitationsBySession] =
    useState<Map<string, MissionControlElicitation[]>>(new Map())
  const [dialogsBySession, setDialogsBySession] =
    useState<Map<string, MissionControlUserDialog[]>>(new Map())
  const [awaitingPlan, setAwaitingPlan] = useState<Set<string>>(new Set())
  const [responding, setResponding] = useState<Set<string>>(new Set())
  const lastPermissionsRef = useRef(NOTHING_APPLIED)
  const lastQuestionsRef = useRef(NOTHING_APPLIED)
  const lastPromptsRef = useRef(NOTHING_APPLIED)
  // Reads can overtake each other: each takes a turn, and one never changes what a later turn said.
  const turnRef = useRef(0)
  const filter = useSessionListFilter()
  // The server refuses these reads while its gate shows; polling resumes once it lifts.
  const gated = useAppGate() !== null
  // A poll for a filter just left never lands after it.
  const filterKeyRef = useRef(filter.key)

  useLayoutEffect(() => { filterKeyRef.current = filter.key }, [filter.key])

  const fetchNow = useCallback(async () => {
    const turn = ++turnRef.current
    const [permissionsText, questionsText, promptsText] = await Promise.all([
      readBody(listUrl("/api/permissions", filter)),
      readBody(listUrl("/api/user-questions", filter)),
      readBody(listUrl("/api/agent-prompts", filter)),
    ])
    if (filterKeyRef.current !== filter.key) return
    const permissions = changedBody<{
      bySession?: Record<string, MissionControlPermission[]>
      plansBySession?: Record<string, unknown[]>
    }>(permissionsText, turn, lastPermissionsRef)
    const questions = changedBody<Partial<UserQuestionsResponse>>(questionsText, turn, lastQuestionsRef)
    const prompts = changedBody<Partial<AgentPromptsResponse>>(promptsText, turn, lastPromptsRef)
    if (permissions) {
      setPermissionsBySession(toMap(permissions.bySession))
      setAwaitingPlan(new Set(toMap(permissions.plansBySession).keys()))
    }
    if (questions) setQuestionsBySession(toMap(questions.bySession))
    if (prompts) {
      setElicitationsBySession(toMap(prompts.elicitationsBySession))
      setDialogsBySession(toMap(prompts.dialogsBySession))
    }
  }, [filter])

  useEffect(() => {
    if (gated) return
    const pollWhenVisible = () => {
      if (document.visibilityState === "visible") void fetchNow()
    }
    pollWhenVisible()
    const id = setInterval(pollWhenVisible, POLL_INTERVAL)
    document.addEventListener("visibilitychange", pollWhenVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener("visibilitychange", pollWhenVisible)
    }
  }, [fetchNow, gated])

  /**
   * After an optimistic removal: the next payload applies even when it is the
   * last one's equal, and no read from before the answer does.
   */
  const supersedeReads = useCallback((applied: RefObject<AppliedBody>) => {
    applied.current = { text: "", turn: turnRef.current + 1 }
  }, [])

  /**
   * Every answer shares a shape: flag the id as in flight, run the call, then
   * always unflag and re-poll so the server's view replaces the optimistic edit.
   */
  const withResponding = useCallback(async <T,>(
    id: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    setResponding((prev) => new Set(prev).add(id))
    try {
      return await run()
    } finally {
      setResponding((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      void fetchNow()
    }
  }, [fetchNow])

  const respond = useCallback((
    sessionId: string,
    requestId: string,
    behavior: PermissionDecision,
  ): Promise<void> => withResponding(requestId, async () => {
    // A refused or failed answer is left alone: the next poll re-surfaces it.
    const accepted = await respondToPermission(sessionId, requestId, behavior)
      .catch(() => false)
    if (!accepted) return
    // Release the card now rather than waiting out the poll.
    setPermissionsBySession((prev) => drop(prev, sessionId, (p) => p.requestId === requestId))
    supersedeReads(lastPermissionsRef)
  }), [withResponding, supersedeReads])

  const answerQuestion = useCallback((
    sessionId: string,
    toolUseId: string,
    answers: UserQuestionAnswers,
    unanswered?: QuestionUnanswered,
  ): Promise<AnswerResult> => withResponding(toolUseId, async () => {
    const result = await submitUserQuestionAnswers(sessionId, toolUseId, answers, unanswered)
    if (result.ok) {
      setQuestionsBySession((prev) => drop(prev, sessionId, (q) => q.toolUseId === toolUseId))
      supersedeReads(lastQuestionsRef)
    }
    return result
  }), [withResponding, supersedeReads])

  const answerElicitation = useCallback((
    sessionId: string,
    requestId: string,
    answer: ElicitationAnswer,
  ): Promise<AnswerResult> => withResponding(requestId, async () => {
    const result = await submitElicitationAnswer(sessionId, requestId, answer)
    if (result.ok) {
      setElicitationsBySession((prev) => drop(prev, sessionId, (e) => e.requestId === requestId))
      supersedeReads(lastPromptsRef)
    } else if (result.error) {
      toast.error(result.error)
    }
    return result
  }), [withResponding, supersedeReads])

  const answerDialog = useCallback((
    sessionId: string,
    requestId: string,
    choice: UserDialogChoice,
  ): Promise<AnswerResult> => withResponding(requestId, async () => {
    const result = await submitUserDialogChoice(sessionId, requestId, choice)
    if (result.ok) {
      setDialogsBySession((prev) => drop(prev, sessionId, (d) => d.requestId === requestId))
      supersedeReads(lastPromptsRef)
    }
    return result
  }), [withResponding, supersedeReads])

  const awaitingPermission = useMemo(
    () => new Set(permissionsBySession.keys()),
    [permissionsBySession],
  )
  const awaitingQuestion = useMemo(
    () => new Set(questionsBySession.keys()),
    [questionsBySession],
  )
  const awaitingElicitation = useMemo(
    () => new Set([...elicitationsBySession]
      .filter(([, requests]) => requests.some((request) => !request.waitingFor))
      .map(([sessionId]) => sessionId)),
    [elicitationsBySession],
  )
  const awaitingDialog = useMemo(
    () => new Set(dialogsBySession.keys()),
    [dialogsBySession],
  )
  const refresh = useCallback(() => { void fetchNow() }, [fetchNow])

  const value = useMemo<PendingHumanInput>(() => ({
    permissionsBySession,
    questionsBySession,
    elicitationsBySession,
    dialogsBySession,
    awaitingPermission,
    awaitingQuestion,
    awaitingElicitation,
    awaitingDialog,
    awaitingPlan,
    responding,
    respond,
    answerQuestion,
    answerElicitation,
    answerDialog,
    refresh,
  }), [
    permissionsBySession, questionsBySession, elicitationsBySession, dialogsBySession,
    awaitingPermission, awaitingQuestion, awaitingElicitation, awaitingDialog,
    awaitingPlan, responding, respond, answerQuestion, answerElicitation, answerDialog, refresh,
  ])

  return (
    <PendingHumanInputContext.Provider value={value}>
      {children}
    </PendingHumanInputContext.Provider>
  )
}

export function usePendingHumanInput(): PendingHumanInput {
  const ctx = useContext(PendingHumanInputContext)
  if (!ctx) {
    throw new Error("usePendingHumanInput must be used within a PendingHumanInputProvider")
  }
  return ctx
}

/** The pending input, or null outside a provider (previews, isolated tests). */
export function usePendingHumanInputOptional(): PendingHumanInput | null {
  return useContext(PendingHumanInputContext)
}
