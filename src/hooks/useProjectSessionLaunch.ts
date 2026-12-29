import { instanceDirName, splitInstanceDirName } from "../../shared/session/instances"
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from "react"
import { toast } from "sonner"
import { useNewSession } from "@/hooks/useNewSession"
import { chooseAgent, isAgentSetUp, knownDefaultAccount, loadAgentAvailability, noAgentSetUp, readAgentAvailability } from "@/lib/agents/availability"
import { fetchStartFolder } from "@/lib/folders"
import { dirNameToPath } from "@/lib/format"
import { loadProjects } from "@/lib/projectsStore"
import type { SessionView } from "../../shared/session/sessionDigest"
import type { PermissionsConfig } from "@/lib/permissions"
import type { SessionAction } from "@/hooks/useSessionState"
import type { SessionController } from "@/lib/sessionLoader"
import {
  DISCOVERED_DIRNAME_KIND,
  agentKindForDirName,
  descriptorForDirName,
  findProjectDirNameForCwd,
  projectDirNameFor,
  type AgentKind,
} from "@/lib/agents"

interface UseProjectSessionLaunchOptions {
  permissionsConfig: PermissionsConfig
  dispatch: Dispatch<SessionAction>
  sessions: SessionController
  isMobile: boolean
  defaultAgentKind: AgentKind
  pendingDirName: string | null
  pendingCwd: string | null
  /** The default account of the pending session's agent, as its account list says. */
  listedDefaultAccount?: string
  model: string
  effort: string
  contextWindowTokens?: number | null
  fastMode: boolean
  ultracode: boolean
  mcpConfig: string | null
  onModelRejected: (rejectedModel: string) => void
}

/**
 * Owns lazy new-session launch state and agent-aware project resolution: a
 * new session starts with an agent that is set up, and can be switched to any
 * other in the same folder until its first message.
 */
export function useProjectSessionLaunch({
  permissionsConfig,
  dispatch,
  sessions,
  isMobile,
  defaultAgentKind,
  pendingDirName,
  pendingCwd,
  listedDefaultAccount,
  model,
  effort,
  contextWindowTokens,
  fastMode,
  ultracode,
  mcpConfig,
  onModelRejected,
}: UseProjectSessionLaunchOptions) {
  const sessionFinalizedRef = useRef<((parsed: SessionView) => void) | null>(null)
  const liveSessionsRefreshRef = useRef<(() => void) | null>(null)
  const [pendingFirstMessage, setPendingFirstMessage] = useState<string | null>(null)

  const newSession = useNewSession({
    permissionsConfig,
    dispatch,
    sessions,
    isMobile,
    onSessionFinalized: (parsed) => {
      sessionFinalizedRef.current?.(parsed)
      // Refresh once optimistically and again after active-session indexing.
      setTimeout(() => liveSessionsRefreshRef.current?.(), 300)
      setTimeout(() => liveSessionsRefreshRef.current?.(), 2000)
    },
    onCreateStarted: setPendingFirstMessage,
    onModelRejected,
    model,
    effort,
    contextWindowTokens,
    fastMode,
    ultracode,
    mcpConfig,
  })
  const beginNewSession = newSession.handleNewSession

  const discoveredDirNameCacheRef = useRef(new Map<string, string | null>())

  const fetchProjects = useCallback(() => loadProjects(), [])

  /** The agent's dirName for a folder: looked up for the agent whose encoding is lossy, encoded for the rest. */
  const dirNameFor = useCallback(async (agentKind: AgentKind, cwd: string): Promise<string> => {
    if (agentKind !== DISCOVERED_DIRNAME_KIND) return projectDirNameFor(agentKind, cwd)
    const cache = discoveredDirNameCacheRef.current
    let known = cache.get(cwd)
    if (known === undefined) {
      known = findProjectDirNameForCwd(await fetchProjects(), cwd, agentKind)
      cache.set(cwd, known)
    }
    // Never run here: encoded fresh from the folder, so every agent stays selectable.
    return projectDirNameFor(agentKind, cwd, known ?? undefined)
  }, [fetchProjects])

  /** The project list's path for a dirName; only it knows the folder behind a lossy one. */
  const projectPathOf = useCallback(async (dirName: string) => (
    (await fetchProjects()).find((project) => project.dirName === dirName)?.path ?? null
  ), [fetchProjects])

  /** What a new session in `dirName` starts with: an agent that is set up, in the real folder; `ready` unless none is. */
  const resolveStart = useCallback(async (dirName: string, cwd: string | undefined, sends: boolean): Promise<{ dirName: string; folder?: string; ready: boolean }> => {
    const folder = cwd ?? await projectPathOf(dirName)
    if (splitInstanceDirName(dirName).instanceId !== "default") return { dirName, folder: folder ?? undefined, ready: true }
    const startsIn = agentKindForDirName(dirName)
    // An empty session starts at once with the folder's own agent; a message on its way, or choosing another, is worth a fresh answer.
    const known = readAgentAvailability()
    const fresh = loadAgentAvailability()
    const availability = known && !sends && isAgentSetUp(known, startsIn) ? known : await fresh
    const ready = !noAgentSetUp(availability)
    if (!folder) return { dirName, ready }
    const agentKind = chooseAgent(availability, [startsIn, defaultAgentKind])
    if (agentKind !== startsIn) return { dirName: await dirNameFor(agentKind, folder), folder, ready }
    // The lossy agent's own project re-derives its dirName from the folder, which normalises a stale one.
    return { dirName: startsIn === DISCOVERED_DIRNAME_KIND ? projectDirNameFor(startsIn, folder) : dirName, folder, ready }
  }, [defaultAgentKind, dirNameFor, projectPathOf])

  const latestStart = useRef(0)
  /** Whether what was begun with `claimStart` is still what the user wants: nothing begun, opened or sent since. */
  const claimStart = useCallback(() => {
    const start = ++latestStart.current
    const navigation = sessions.navigation()
    return () => start === latestStart.current && navigation === sessions.navigation()
  }, [sessions])

  /** The account and folder the pending session was begun in, to return to when its provider is switched back. */
  const [begunIn, setBegunIn] = useState<{ dirName: string; folder?: string; accountId?: string } | null>(null)

  /** The pending session was begun before anything said which account its agent defaults to. */
  const [accountUnknown, setAccountUnknown] = useState(false)

  /** Opens the draft under an account: the chosen one, else the agent's default as far as the server has said it. */
  const beginUnder = useCallback((nativeDirName: string, folder: string | undefined, accountId: string | undefined) => {
    const id = accountId ?? knownDefaultAccount(readAgentAvailability(), agentKindForDirName(nativeDirName))
    const dirName = instanceDirName(id ?? "default", nativeDirName)
    beginNewSession(dirName, folder, id === "default")
    setAccountUnknown(id === undefined)
    return dirName
  }, [beginNewSession])

  /**
   * Resolves whether it started: not when the user moved on while it was
   * worked out, nor, with `needsAgent`, when no agent could take its message.
   */
  const handleStartNewSession = useCallback(async (dirName: string, cwd?: string, needsAgent = false, accountId?: string): Promise<boolean> => {
    const isCurrent = claimStart()
    const resolved = await resolveStart(dirName, cwd, needsAgent)
    if (!isCurrent() || (needsAgent && !resolved.ready)) return false
    const { instanceId, nativeDirName } = splitInstanceDirName(resolved.dirName)
    // An account belongs to its agent: one that fell back to another agent starts under that one's default.
    const sameAgent = agentKindForDirName(resolved.dirName) === agentKindForDirName(dirName)
    const chosen = instanceId !== "default" ? instanceId : sameAgent ? accountId : undefined
    setBegunIn({ dirName: beginUnder(nativeDirName, resolved.folder, chosen), folder: resolved.folder, accountId: chosen })
    return true
  }, [beginUnder, claimStart, resolveStart])

  const handleStartNewFolder = useCallback((cwd: string) => {
    const dirName = projectDirNameFor(defaultAgentKind, cwd)
    void handleStartNewSession(dirName, cwd)
  }, [defaultAgentKind, handleStartNewSession])

  /** Start where the server has this person start; "none" where it leaves that to them. */
  const handleStartInStartFolder = useCallback(async (): Promise<"started" | "none" | "moved-on"> => {
    const isCurrent = claimStart()
    const folder = await fetchStartFolder().catch(() => null)
    if (!isCurrent()) return "moved-on"
    if (!folder) return "none"
    return await handleStartNewSession(projectDirNameFor(defaultAgentKind, folder), folder) ? "started" : "moved-on"
  }, [claimStart, defaultAgentKind, handleStartNewSession])

  const { creatingSession, createError } = newSession
  useEffect(() => {
    if (!accountUnknown || !listedDefaultAccount || !pendingDirName || creatingSession || createError) return
    beginUnder(splitInstanceDirName(pendingDirName).nativeDirName, pendingCwd ?? undefined, listedDefaultAccount)
  }, [accountUnknown, listedDefaultAccount, pendingDirName, pendingCwd, creatingSession, createError, beginUnder])

  const handlePendingSessionAgentChange = useCallback(async (agentKind: AgentKind, accountId?: string) => {
    if (!pendingDirName || creatingSession) return
    const isCurrent = claimStart()
    // Another account of the same agent needs nothing looked up, so a message sent right after already goes under it.
    if (accountId !== undefined && pendingCwd !== null && agentKindForDirName(pendingDirName) === agentKind) {
      beginUnder(splitInstanceDirName(pendingDirName).nativeDirName, pendingCwd, accountId)
      return
    }
    const folder = pendingCwd
      ?? await projectPathOf(pendingDirName)
      ?? (descriptorForDirName(pendingDirName).dirName.lossy ? null : dirNameToPath(pendingDirName))
    if (!folder) {
      // Several folders share this agent's name for it, so only the user can say which.
      if (isCurrent()) toast.error("Choose this session's folder first, then switch.")
      return
    }
    const origin = begunIn
    const original = origin?.folder === folder && agentKindForDirName(origin.dirName) === agentKind
    const dirName = original && !accountId ? origin.dirName : await dirNameFor(agentKind, folder)
    if (isCurrent()) beginUnder(splitInstanceDirName(dirName).nativeDirName, folder, accountId ?? (original ? origin.accountId : undefined))
  }, [pendingDirName, pendingCwd, creatingSession, begunIn, claimStart, projectPathOf, dirNameFor, beginUnder])

  /** A message on its way settles the provider: a switch still being worked out is dropped. */
  const createSession = newSession.createAndSend
  const createAndSend = useCallback<typeof createSession>((...args) => {
    latestStart.current += 1
    return createSession(...args)
  }, [createSession])

  const pendingSessionInfo = useMemo(() => {
    if (!newSession.creatingSession || !pendingDirName) return null
    return {
      dirName: pendingDirName,
      cwd: pendingCwd,
      firstMessage: pendingFirstMessage ?? undefined,
    }
  }, [newSession.creatingSession, pendingDirName, pendingCwd, pendingFirstMessage])

  useEffect(() => {
    if (!pendingDirName) {
      setPendingFirstMessage(null)
    }
  }, [pendingDirName])

  return {
    creatingSession: newSession.creatingSession,
    createError: newSession.createError,
    clearCreateError: newSession.clearCreateError,
    createAndSend,
    cancelCreation: newSession.cancelCreation,
    worktreeEnabled: newSession.worktreeEnabled,
    setWorktreeEnabled: newSession.setWorktreeEnabled,
    sessionFinalizedRef,
    liveSessionsRefreshRef,
    pendingSessionInfo,
    pendingAgentKindChange: handlePendingSessionAgentChange,
    pendingAccountUnknown: pendingDirName !== null && accountUnknown,
    /** The agent whose own account the pending session was begun under, if any. */
    pendingAccountAgent: pendingDirName && begunIn && splitInstanceDirName(begunIn.dirName).instanceId !== "default"
      ? agentKindForDirName(begunIn.dirName)
      : null,
    handleStartNewSession,
    handleStartNewFolder,
    handleStartInStartFolder,
  }
}
