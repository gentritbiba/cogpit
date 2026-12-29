import type { PermissionRequest } from "../../shared/contracts/permissions"
import { isRecord } from "../../shared/objects"
import type { MissionControlQuestion } from "../../shared/contracts/missionControl"
import type { UsageCostTokenTotals } from "../../shared/contracts/usageCost"
import type {
  AgentDescriptor,
  AgentKind,
  ModelOption,
  PermissionsConfig,
} from "../../shared/session/agent-descriptors"
import type { UsageCostRecord } from "./usageScanners"

/**
 * The live side of an agent: the CLI process or RPC connection Cogpit talks to,
 * as opposed to the transcript grammar (`AgentFormat`) or the files on disk
 * (`AgentStore`).
 *
 * The three CLIs share nothing below this line — an in-process Agent SDK query,
 * a JSONL-over-stdio app-server, and a vscode-jsonrpc session server. Each
 * adapter wraps the transport module that already speaks its protocol; none of
 * them reimplements it. What the adapters add is a single vocabulary, so a
 * route can start, send to, interrupt, stop and answer any agent without
 * naming one.
 */

import type { ApprovalDecision, UserQuestionAnswers, PendingPlan, PlanResponse, QuestionUnanswered } from "../../shared/contracts/pendingInput"

export type { ApprovalDecision, QuestionUnanswered, UserQuestionAnswers }
export type { PendingPlan, PlanResponse }

export interface ImageAttachment {
  data: string
  mediaType: string
}

/** Cogpit's access picker, before each agent translates it to its own policy. */
export type AgentPermissions = PermissionsConfig

/** Settings a caller may attach to a spawn or a send. */
export interface AgentTurnSettings {
  permissions?: AgentPermissions
  model?: string
  effort?: string
  contextWindowTokens?: number | null
  fastMode?: boolean
  ultracode?: boolean
  mcpConfig?: string | null
}

export interface StartSessionRequest extends AgentTurnSettings {
  /** Project dirName the session is being created under. */
  dirName: string
  /** Absolute working directory the agent runs in. */
  cwd: string
  message?: string
  images?: ImageAttachment[]
  /** Session title, applied however the agent supports it. */
  name?: string
  worktreeName?: string
  signal?: AbortSignal
  /** Awaited in the initialized cwd before the first provider prompt. */
  beforeFirstTurn?: (identity: { sessionId?: string; cwd: string; nativeWorktree?: boolean }) => Promise<void>
  /**
   * Told the new session's id once, as soon as the runtime knows it and before
   * anything that can still fail, so a start that fails after the agent has
   * created the session still leaves its id known. Only an id the agent itself
   * reported is passed; a session recognised by elimination never is.
   *
   * Must not throw. Runtimes call it through `reportSessionId`, which logs a
   * throw and carries on, since it can run inside a transport callback that has
   * no way to fail the start.
   */
  onSessionId?: (sessionId: string) => void
}

export interface StartedSession {
  sessionId: string
  dirName: string
  /** The initialized directory when the runtime creates a worktree. */
  cwd?: string
  /** Transcript path relative to the agent's sessions root. */
  fileName: string
  filePath: string
  /** The permission mode the agent reported running in, which a start that asked for none leaves to the agent. */
  permissionMode?: string
  /**
   * Transcript bytes already on disk, when the spawn managed to read them.
   * Only older clients read it; the current one loads the tail instead.
   */
  initialContent?: string
}

export interface SendRequest extends AgentTurnSettings {
  /** Informational delivery may join active work, but must never open a new turn. */
  onlyWhileRunning?: boolean
  notification?: boolean
  deliveryIntent?: "queue" | "steer" | "restart"
  commandId?: string
  message?: string
  images?: ImageAttachment[]
  /** Working directory, when the caller knows it; recovered otherwise. */
  cwd?: string
  /** Transcript path, when the caller already resolved it. */
  filePath?: string | null
}

/** What became of a turn, normalised across three unrelated completion signals. */
export interface TurnResult {
  isError: boolean
  message?: string
}

export interface SendOutcome {
  /**
   * `enqueued`/`steered` mean the message joined a turn already running;
   * `started` opened a new one; `busy` means the agent refused it.
   */
  delivery: "enqueued" | "steered" | "started" | "busy"
  turnId?: string
  /**
   * Present only when this agent reports the turn's outcome on the request that
   * started it — a Claude resume and the legacy Codex CLI both do, and their
   * HTTP responses stay open until it settles. The others report completion out
   * of band through the transcript, and a caller must not wait for them.
   */
  completion?: Promise<TurnResult>
}

/** A pending tool approval, in the shape the permission bar renders. */
export interface PendingApproval extends PermissionRequest {
  sessionId: string
  availableDecisions: ApprovalDecision[]
  /** One-line gist for lists, when the tool summary of `input` would leave out what is being approved. */
  summary?: string
}

export type PendingQuestion = MissionControlQuestion

/**
 * What `stopAll` achieved. Failures are counted per item, not per agent,
 * because a kill-all reports how many turns it could not stop — and the
 * granularities genuinely differ: Codex interrupts one turn at a time while
 * Copilot destroys one session at a time.
 */
export interface StopAllResult {
  stopped: number
  failed: number
}

/** A request a batch approval answered, named the way a transcript can be searched for it. */
export type ResolvedApproval = Pick<PermissionRequest, "requestId" | "toolUseId" | "toolName">

export function resolvedApproval({ requestId, toolUseId, toolName }: ResolvedApproval): ResolvedApproval {
  return { requestId, toolUseId, toolName }
}

/** Answers every runtime reads whole: anything else would be delivered in part and logged in full. */
export function isUserQuestionAnswers(value: unknown): value is UserQuestionAnswers {
  if (typeof value === "string") return true
  const values = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : null
  return values !== null && values.every((answer) => typeof answer === "string")
}

export function isQuestionUnanswered(value: unknown): value is QuestionUnanswered {
  return value === "skipped" || value === "replied_in_chat"
}

/**
 * An answer a runtime accepted. `message` is null when the turn that asked took
 * it. An agent that reads its next message as the answer returns that message
 * instead, unsent: the caller delivers it with `send`, like any other prompt.
 */
export interface AcceptedAnswer {
  message: SendRequest | null
  durableQuestion?: { instanceId: string; sessionId: string; requestId: string }
  onDelivered?: () => void
}

/** Where to fork a session: its transcript lines, and the line the first dropped turn starts on (null keeps every turn). */
export interface ForkPoint {
  lines: string[]
  cutLine: number | null
}

export interface ForkedSession {
  sessionId: string
  /** Transcript path relative to the agent's sessions root. */
  fileName: string
}

/** Token totals already attributed per session and model by the durable scan. */
export type CountedUsage = ReadonlyMap<string, ReadonlyMap<string, UsageCostTokenTotals>>

/**
 * A failure a route can turn into an HTTP response without knowing which agent
 * produced it. Anything else that escapes an adapter is an unexpected error and
 * becomes a 500.
 */
export class AgentRuntimeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = "AgentRuntimeError"
  }
}

/** What a runtime knows about a session's work, from the process it holds. */
export interface RuntimeActivity {
  /** A connection exists that can take a follow-up without a resume. */
  live: boolean
  /** A turn is in flight right now. */
  running: boolean
  /** Agents the session started are still working, whether or not a turn is in flight. */
  agentsRunning: boolean
}

/** The activity of a session no runtime holds. */
export const NO_ACTIVITY: RuntimeActivity = Object.freeze({ live: false, running: false, agentsRunning: false })

export interface AgentRuntime {
  isBusy?(): boolean
  readonly instanceId?: string
  readonly kind: AgentKind
  readonly descriptor: AgentDescriptor
  /** Create a session and open its first turn. */
  start(req: StartSessionRequest): Promise<StartedSession>
  /** Deliver a message, resuming the session first when it is not live. */
  send(sessionId: string, req: SendRequest): Promise<SendOutcome>
  waitForCompletion?(sessionId: string, turnId: string): Promise<TurnResult>
  /** Stop the turn in flight, keeping the session. False when none was. */
  interrupt(sessionId: string): Promise<boolean>
  /** End the session. False when this runtime held nothing for the id. */
  stop(sessionId: string): Promise<boolean>
  /** Stop everything this runtime holds. */
  stopAll(): Promise<StopAllResult>
  /** Delete the session's own record of itself, then its transcript. */
  deleteSession(sessionId: string, filePath: string): Promise<void>
  activity(sessionId: string): RuntimeActivity
  /** True when this runtime holds any state for the id. */
  hasSession(sessionId: string): boolean
  /** Sessions with work in flight. */
  listActive(): Array<{ sessionId: string; turnId?: string }>
  /** Approvals blocking a session, or every one this runtime holds. */
  listPendingApprovals(sessionId?: string): PendingApproval[]
  respondToApproval(
    sessionId: string,
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<boolean>
  /**
   * Answer every approval a session is blocked on. Batch semantics are the
   * agent's own — atomic, validate-then-parallel, or sequential with a
   * re-entrancy check — but none of them may widen a decision, so all three go
   * through `selectAvailableDecision` first.
   */
  respondToAllApprovals(
    sessionId: string,
    decision: ApprovalDecision,
  ): Promise<ResolvedApproval[]>
  /** Questions blocking a session, or every one this runtime holds. */
  listPendingQuestions(sessionId?: string): PendingQuestion[]
  listPendingPlans?(sessionId?: string): PendingPlan[]
  respondToPlan?(sessionId: string, requestId: string, response: PlanResponse): Promise<boolean>
  /**
   * Null when the question is not pending. `unanswered` reaches only a runtime
   * whose descriptor sets `capabilities.skipQuestions`. With `exact`, a runtime
   * that would also match by the words asks for the very `questionId`.
   */
  answerQuestion(
    sessionId: string,
    questionId: string,
    answers: UserQuestionAnswers,
    unanswered?: QuestionUnanswered,
    exact?: boolean,
  ): Promise<AcceptedAnswer | null>
  /** Account, usage and capability snapshot, in this agent's own wire shape. */
  describeRuntime(force?: boolean): Promise<unknown>
  /**
   * Models the CLI offers right now, or null when it cannot be asked (missing,
   * offline, erroring) so the caller keeps whatever list it last had.
   */
  listModels(): Promise<ModelOption[] | null>
  /**
   * Usage from sessions this runtime holds open that has not reached their
   * transcripts yet, from those in `sessionIds` alone when it is given. A
   * runtime that reports cumulative totals returns only the growth over
   * `alreadyCounted`; one whose CLI appends usage as it goes has nothing to
   * add.
   */
  liveUsageRecords(alreadyCounted: CountedUsage, sessionIds?: ReadonlySet<string>): Promise<UsageCostRecord[]>
  /**
   * Fork a session through the CLI's own API, keeping the turns through the
   * fork point. Only offered by a runtime whose `capabilities.nativeFork`
   * is set; the rest branch by copying and cutting the transcript.
   */
  fork(sessionId: string, at: ForkPoint): Promise<ForkedSession>
  /** Tear down the transport itself. */
  shutdown(): Promise<void>
}

const startingSessions = new Set<string>()
export function isSessionStarting(sessionId: string): boolean { return startingSessions.has(sessionId) }
export function finishSessionStartup(sessionId: string): void { startingSessions.delete(sessionId) }

/** Hand a start's new session id to its caller, which only observes the start and so cannot break it. */
export function reportSessionId(req: StartSessionRequest, sessionId: string): void {
  if (req.beforeFirstTurn) startingSessions.add(sessionId)
  try {
    req.onSessionId?.(sessionId)
  } catch (error) {
    console.error(`[agents] onSessionId failed for session ${sessionId}:`, error)
  }
}

/**
 * Pick the decision to actually apply, without ever widening access.
 *
 * "Always allow" may safely degrade to a one-time allow when an agent does not
 * offer session grants for a request; a one-time allow never broadens into one,
 * and a deny never becomes an allow. Null means the request cannot be answered
 * this way at all, and the caller must say so rather than silently pick
 * something else — which is what the Copilot batch path used to do.
 */
export function selectAvailableDecision(
  available: readonly ApprovalDecision[],
  requested: ApprovalDecision,
): ApprovalDecision | null {
  if (available.includes(requested)) return requested
  if (requested === "allow_always" && available.includes("allow")) return "allow"
  return null
}
