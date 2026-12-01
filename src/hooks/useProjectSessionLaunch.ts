import { splitInstanceDirName } from "../../shared/session/instances"
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from "react"
import { useNewSession } from "@/hooks/useNewSession"
import { chooseAgent, loadAgentAvailability, readAgentAvailability } from "@/lib/agents/availability"
import { dirNameToPath } from "@/lib/format"
import { loadProjects } from "@/lib/projectsStore"
import type { SessionView } from "../../shared/session/sessionDigest"
import type { PermissionsConfig } from "@/lib/permissions"
import type { SessionAction } from "@/hooks/useSessionState"
import type { SessionController } from "@/lib/sessionLoader"
import {
  DISCOVERED_DIRNAME_KIND,
  agentKindForDirName,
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

  /** The dirName and folder a new session in `dirName` starts with: an agent that is set up, in the real folder. */
  const resolveStart = useCallback(async (dirName: string, cwd?: string): Promise<{ dirName: string; folder?: string }> => {
    const folder = cwd ?? await projectPathOf(dirName)
    if (!folder) return { dirName }
    if (splitInstanceDirName(dirName).instanceId !== "default") return { dirName, folder }
    const startsIn = agentKindForDirName(dirName)
    const availability = readAgentAvailability() ?? await loadAgentAvailability()
    const agentKind = chooseAgent(availability, [startsIn, defaultAgentKind])
    if (agentKind !== startsIn) return { dirName: await dirNameFor(agentKind, folder), folder }
    // The lossy agent's own project re-derives its dirName from the folder, which normalises a stale one.
    return { dirName: startsIn === DISCOVERED_DIRNAME_KIND ? projectDirNameFor(startsIn, folder) : dirName, folder }
  }, [defaultAgentKind, dirNameFor, projectPathOf])

  const latestStart = useRef(0)
  /** Resolves whether it started: not when the user went elsewhere while it was worked out. */
  const handleStartNewSession = useCallback(async (dirName: string, cwd?: string): Promise<boolean> => {
    const start = ++latestStart.current
    const shown = sessions.showing()
    const resolved = await resolveStart(dirName, cwd)
    const now = sessions.showing()
    if (start !== latestStart.current || now?.dirName !== shown?.dirName || now?.fileName !== shown?.fileName) return false
    beginNewSession(resolved.dirName, resolved.folder)
    return true
  }, [beginNewSession, resolveStart, sessions])

  const handleStartNewFolder = useCallback((cwd: string) => {
    const dirName = projectDirNameFor(defaultAgentKind, cwd)
    void handleStartNewSession(dirName, cwd)
  }, [defaultAgentKind, handleStartNewSession])

  const handlePendingSessionAgentChange = useCallback(async (agentKind: AgentKind) => {
    if (!pendingDirName) return
    const start = ++latestStart.current
    const folder = pendingCwd ?? await projectPathOf(pendingDirName) ?? dirNameToPath(pendingDirName)
    const dirName = await dirNameFor(agentKind, folder)
    if (start === latestStart.current && sessions.showing() === null) beginNewSession(dirName, folder)
  }, [pendingDirName, pendingCwd, projectPathOf, dirNameFor, beginNewSession, sessions])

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
    createAndSend: newSession.createAndSend,
    cancelCreation: newSession.cancelCreation,
    worktreeEnabled: newSession.worktreeEnabled,
    setWorktreeEnabled: newSession.setWorktreeEnabled,
    sessionFinalizedRef,
    liveSessionsRefreshRef,
    pendingSessionInfo,
    pendingAgentKindChange: handlePendingSessionAgentChange,
    handleStartNewSession,
    handleStartNewFolder,
  }
}
