import { useState, useEffect, useCallback, useMemo, useRef, memo, type ReactNode } from "react"
import { Search } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { authFetch } from "@/lib/auth"
import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"
import { dirNameToPath, projectName } from "@/lib/format"
import { sortSessionsByRecency } from "../../../shared/session-ordering"
import type { ActiveSessionInfo } from "./types"
import { usePty } from "@/contexts/PtyContext"
import { useSessionInventory } from "@/contexts/SessionInventoryContext"
import { usePendingHumanInput } from "@/contexts/PendingHumanInputContext"
import type { DeleteSession, PendingSessionInfo, StartInStartFolder } from "@/components/session-browser/types"
import { useSessionNames } from "@/hooks/useSessionNames"
import { useProjectNames } from "@/hooks/useProjectNames"
import { useIsMobile } from "@/hooks/useIsMobile"
import { useLocalStorage } from "@/hooks/useLocalStorage"
import { checkoutOf } from "@/lib/projectWorktrees"
import { hapticMedium } from "@/lib/haptics"
import { cn } from "@/lib/utils"
import { useCapability } from "@/hooks/useCapability"
import { useListedPermissions } from "@/hooks/useListedPermissions"
import { useSessionBoards } from "@/hooks/useSessionBoards"
import { useSessionContentSearch } from "@/hooks/useSessionContentSearch"
import { ConversationSearchResults } from "@/components/session-search/ConversationSearchResults"
import { handleSearchKeyDown } from "@/components/session-search/searchKeyboard"
import type { OpenSearchQuote } from "@/components/session-search/types"
import { usePullRequestSessionSearch } from "@/hooks/usePullRequestSessionSearch"
import { useEditionUi } from "@/edition/hooks"
import { useSessionListFilter } from "@/lib/sessionListFilter"
import { matchesSessionSearch } from "../../../shared/session/sessionSearch"
import { agentKindForDirName, getResumeSpawn, type AgentKind } from "@/lib/agents"
import { useProjects } from "@/lib/projectsStore"
import { useSessionArchive } from "@/hooks/useSessionArchive"
import { isSessionLive, listedSessions, projectGroupKey, sessionTitle } from "./sessionListView"
import { attentionBySession } from "./attentionGroups"
import { foldCrewRows, memberStatus, type CrewPendingInput } from "./crew"
import { AttentionStrip } from "./AttentionStrip"
import { LiveSessionsFeedback, SessionListOptions, SessionSearchField } from "./LiveSessionsChrome"
import { SessionCardList, type SessionListSharedProps } from "./SessionCardList"
import { ProjectScopePicker } from "./ProjectScopePicker"
import { NewSessionButton, type NewSessionProject } from "./NewSessionButton"
import { mergeSessions, projectScopeOptions, scopeSessions } from "./projectScope"
import { useOlderSessions, type OlderSessionsTarget } from "./useOlderSessions"

// Re-export extracted modules so external imports remain unchanged
export { SessionRow } from "./SessionRow"
export type { ActiveSessionInfo, RunningProcess } from "./types"

interface LiveSessionsProps {
  historyProject?: string | null
  externalSearch?: string
  activeSessionKey: string | null
  onSelectSession: (dirName: string, fileName: string) => void
  onOpenQuoteSource?: OpenSearchQuote
  onDuplicateSession?: (dirName: string, fileName: string) => void
  onDeleteSession?: DeleteSession
  onNewSession?: (dirName: string, cwd?: string) => void
  /** Starts a session in a folder; with `onNewSession` it lets the list offer every project. */
  onNewFolder?: (cwd: string) => void
  /** Starts where the server has the person start, while no project of theirs is known. */
  onNewInStartFolder?: StartInStartFolder
  /** The agent a session started in a new folder runs. */
  defaultAgentKind?: AgentKind
  creatingSession?: boolean
  /** Info about a session being created — shows a placeholder row */
  pendingSession?: PendingSessionInfo | null
  /** Ref to expose an imperative refresh callback */
  refreshRef?: React.MutableRefObject<(() => void) | null>
  /** Warm the session cache for a row on hover-intent so a subsequent click is instant. */
  onPrefetchSession?: (dirName: string, fileName: string) => void
  /** Closes the header row, after the list's own actions. */
  headerActions?: ReactNode
}

const ALL_PROJECTS: OlderSessionsTarget = { key: "all" }

/** The project the user is in: the open session's, else the one they worked in last; never one only shared with them. */
function projectAtHand(sessions: readonly ActiveSessionInfo[], activeSessionKey: string | null): NewSessionProject | null {
  const placed = sessions.filter((candidate) => candidate.cwd && candidate.access?.mine !== false)
  const session = placed.find((candidate) => `${candidate.dirName}/${candidate.fileName}` === activeSessionKey)
    ?? placed.find((candidate) => !candidate.archived)
  if (!session?.cwd) return null
  const { dirName, cwd } = checkoutOf(session.dirName, session.cwd)
  return { dirName, cwd, label: projectName(cwd) }
}

export const LiveSessions = memo(function LiveSessions({ historyProject, externalSearch, activeSessionKey, onSelectSession, onOpenQuoteSource, onDuplicateSession, onDeleteSession, onNewSession, onNewFolder, onNewInStartFolder, defaultAgentKind, creatingSession, pendingSession, refreshRef, onPrefetchSession, headerActions }: LiveSessionsProps) {
  const { names: sessionNames, rename: renameSession } = useSessionNames()
  const { names: projectNames, rename: renameProject } = useProjectNames()
  const pty = usePty()
  const canUseTerminal = useCapability("terminal")
  const canKillAny = useCapability("killAny")
  const permissionsOf = useListedPermissions()
  const listFilter = useSessionListFilter()
  const { Control: FilterControl, Empty: FilterEmpty } = useEditionUi().sessionListFilter ?? {}
  const {
    sessions,
    procBySession,
    newlyCompleted,
    loading,
    error: fetchError,
    refresh: fetchData,
    removeSession,
    acknowledgeCompleted,
    showArchived,
    setShowArchived,
    setSearchActive,
    archivedCount,
  } = useSessionInventory()
  const input = usePendingHumanInput()
  const {
    awaitingPermission,
    awaitingQuestion,
    awaitingElicitation,
    awaitingDialog,
    awaitingPlan,
  } = input
  const awaitingPrompt = useMemo(
    () => new Set([...awaitingElicitation, ...awaitingDialog]),
    [awaitingElicitation, awaitingDialog],
  )
  const [killingPids, setKillingPids] = useState<Set<number>>(new Set())
  const [localQuery, setSearchQuery] = useState("")
  const searchQuery = externalSearch ?? localQuery
  const boards = useSessionBoards(Boolean(searchQuery.trim()))
  const [searchOpen, setSearchOpen] = useState(false)
  const searchToggleRef = useRef<HTMLButtonElement>(null)
  const [newSessionPickerOpen, setNewSessionPickerOpen] = useState(false)
  // Which project the sidebar is focused on; null lists every project. Kept
  // per device, since projects differ between devices and DeviceRoot remounts
  // on a device change.
  const [storedScope, setStoredScope] = useLocalStorage<string | null>(
    useDeviceScopedKey("live-sessions-project-scope"),
    null,
  )
  const browsing = historyProject !== undefined
  const { projects } = useProjects(browsing)
  const [selection, setSelection] = useState<string | null>()
  const path = projects.find((project) => project.dirName === historyProject)?.path
  const projectScope = browsing
    ? selection === undefined ? historyProject ? projectGroupKey(path ?? dirNameToPath(historyProject)) : null : selection
    : storedScope
  const setProjectScope = browsing ? setSelection : setStoredScope
  // Sessions another session started through Cogpit fold under it; a search lists every match on its own.
  const [groupCrewsSetting, setGroupCrews] = useLocalStorage<boolean>(
    useDeviceScopedKey("live-sessions-group-crews"),
    true,
  )
  const groupCrewsPreferred = groupCrewsSetting !== false
  const searching = Boolean(searchQuery.trim())
  const searchShown = searchOpen || searching
  function closeSearch(): void {
    setSearchQuery("")
    setSearchOpen(false)
    searchToggleRef.current?.focus()
  }
  const groupCrews = groupCrewsPreferred && !searching
  // A search looks through everything, so archived sessions join the list
  // while one is active even when the toggle is off.
  const listArchived = showArchived || searching
  useEffect(() => {
    setSearchActive(searching)
    return () => setSearchActive(false)
  }, [searching, setSearchActive])
  const timeoutHandlesRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const mountedRef = useRef(false)

  const scheduleTimeout = useCallback((callback: () => void, delay: number) => {
    if (!mountedRef.current) return
    const handle = setTimeout(() => {
      timeoutHandlesRef.current.delete(handle)
      if (mountedRef.current) callback()
    }, delay)
    timeoutHandlesRef.current.add(handle)
  }, [])

  useEffect(() => {
    const timeoutHandles = timeoutHandlesRef.current
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const handle of timeoutHandles) clearTimeout(handle)
      timeoutHandles.clear()
    }
  }, [])

  // Expose imperative refresh so a parent can force a data fetch (for example,
  // after session finalization). The callback is installed only after commit.
  useEffect(() => {
    if (!refreshRef) return
    refreshRef.current = fetchData
    return () => {
      if (refreshRef.current === fetchData) refreshRef.current = null
    }
  }, [fetchData, refreshRef])

  const isMobile = useIsMobile()
  const pullRequestResults = usePullRequestSessionSearch<ActiveSessionInfo>(searchQuery, listFilter)

  const visibleSessions = useMemo(
    () => listedSessions(sessions, listArchived),
    [sessions, listArchived],
  )
  const hiddenArchivedCount = listArchived ? 0 : archivedCount

  const crewPending = useMemo<CrewPendingInput>(
    () => ({ awaitingPermission, awaitingQuestion, awaitingPrompt, awaitingPlan }),
    [awaitingPermission, awaitingQuestion, awaitingPrompt, awaitingPlan],
  )
  const memberStatusOf = useCallback(
    (member: ActiveSessionInfo) => memberStatus(member, procBySession, crewPending),
    [procBySession, crewPending],
  )
  // Crews always fold for triage: the strip lists the sessions the user started.
  const crews = useMemo(() => foldCrewRows(visibleSessions), [visibleSessions])

  const attention = useMemo(() => attentionBySession(input, sessions, (session) => permissionsOf(session.access).canInteract),
    [input, sessions, permissionsOf])
  const requestCounts = useMemo(() => {
    const counts = new Map(attention.map((item) => [item.session.sessionId, item.count ?? 1]))
    if (groupCrewsPreferred) {
      for (const [root, members] of crews.crewOf) {
        const total = members.reduce((sum, member) => sum + (counts.get(member.sessionId) ?? 0), counts.get(root) ?? 0)
        counts.set(root, total)
      }
    }
    return counts
  }, [attention, crews, groupCrewsPreferred])
  const listedUnits = groupCrewsPreferred ? crews.topLevel : visibleSessions
  const scopeOptions = useMemo(() => {
    const options = projectScopeOptions(listedUnits, procBySession, projectNames, requestCounts, crews.crewOf)
    if (!browsing) return options
    const byKey = new Map(options.map((option) => [option.key, option]))
    for (const project of projects) {
      const key = projectGroupKey(project.path)
      const entry = byKey.get(key)
      if (entry) {
        if (!entry.dirNames.includes(project.dirName)) entry.dirNames.push(project.dirName)
      } else {
        const option = { key, dirName: project.dirName, dirNames: [project.dirName], cwd: project.path,
          customName: projectNames[project.dirName], total: project.sessionCount, live: 0, needsYou: 0, crews: 0, worktrees: 0 }
        options.push(option)
        byKey.set(key, option)
      }
    }
    return options
  }, [listedUnits, procBySession, projectNames, requestCounts, crews.crewOf, browsing, projects])
  const focusedProject = projectScope === null
    ? null
    : scopeOptions.find((option) => option.key === projectScope) ?? null
  const conversationSearch = useSessionContentSearch(searchQuery, listFilter, focusedProject?.cwd)
  const focusedProjectLabel = focusedProject?.customName ?? projectScope
  const older = useOlderSessions(projectScope === null ? ALL_PROJECTS : focusedProject, listArchived, listFilter)
  useEffect(() => {
    if (browsing && focusedProject && !older.loaded && !older.loading && !older.error) void older.load()
  }, [browsing, focusedProject, older])
  const scopedSessions = useMemo(
    () => mergeSessions(scopeSessions(visibleSessions, projectScope, groupCrews), older.sessions),
    [visibleSessions, projectScope, groupCrews, older.sessions],
  )

  const locallyFilteredSessions = useMemo(() => {
    if (!searching) return scopedSessions
    return scopedSessions.filter((session) => {
      const customSessionName = sessionNames[session.sessionId]
      const customProjectName = projectNames[session.dirName]
      const board = boards.get(session.sessionId)
      const notes = board?.sections.flatMap((section) => [section.title, ...section.items]) ?? []
      return matchesSessionSearch(session, searchQuery, [customSessionName, customProjectName, board?.title, ...notes])
    })
  }, [scopedSessions, searching, searchQuery, sessionNames, projectNames, boards])
  const filteredSessions = useMemo(
    () => (pullRequestResults.results
      ? scopeSessions(pullRequestResults.results, projectScope, groupCrews)
      : locallyFilteredSessions),
    [pullRequestResults.results, projectScope, groupCrews, locallyFilteredSessions],
  )

  // Focused, every card already carries its status, so the strip would repeat it.
  const showAttentionStrip = !searching && attention.length > 0 && projectScope === null
  const focusedArchivable = useMemo(
    () => (projectScope === null
      ? []
      : scopedSessions.filter((session) => !session.archived
        && permissionsOf(session.access).archive
        && !isSessionLive(session, procBySession.get(session.sessionId)))),
    [projectScope, scopedSessions, procBySession, permissionsOf],
  )

  // Focus refresh and live polling are owned by SessionInventoryProvider so the
  // sidebar and Mission Control share a single poll.

  // A focused sidebar shows a new session only when it belongs to that project.
  const showPendingSession = projectScope === null || (pendingSession != null
    && projectGroupKey(pendingSession.cwd || dirNameToPath(pendingSession.dirName)) === projectScope)

  // Idle-warm the LRU cache for the top few recent sessions after the sidebar
  // first loads. Subsequent clicks on any of them become cache hits and the
  // load dispatches synchronously. Bounded to a handful — more would just
  // push recently-viewed sessions out of the LRU (MAX_ENTRIES=5).
  const didWarmUpRef = useRef(false)
  useEffect(() => {
    if (didWarmUpRef.current) return
    if (!onPrefetchSession) return
    if (sessions.length === 0) return
    didWarmUpRef.current = true
    // Schedule on idle so the main thread is free during the post-boot render.
    const topThree = sortSessionsByRecency(sessions).slice(0, 3)
    const glob = globalThis as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (handle: number) => void
    }
    const run = () => {
      for (const s of topThree) onPrefetchSession(s.dirName, s.fileName)
    }
    let idleHandle: number | null = null
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    if (typeof glob.requestIdleCallback === "function") {
      idleHandle = glob.requestIdleCallback(run, { timeout: 1500 })
    } else {
      timeoutHandle = setTimeout(run, 300)
    }
    // Cancel the pending callback if the sidebar unmounts before it fires.
    return () => {
      if (idleHandle != null && typeof glob.cancelIdleCallback === "function") {
        glob.cancelIdleCallback(idleHandle)
      }
      if (timeoutHandle != null) clearTimeout(timeoutHandle)
    }
  }, [sessions, onPrefetchSession])

  const handleKill = useCallback(async (pid: number, e: React.MouseEvent) => {
    e.stopPropagation()
    setKillingPids(prev => new Set(prev).add(pid))
    try {
      const response = await authFetch("/api/kill-process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pid }),
      })
      if (!response.ok) throw new Error("Could not stop session")
      scheduleTimeout(fetchData, 1500)
    } catch {
      toast.error("Could not stop session")
    }
    scheduleTimeout(() => {
      setKillingPids(prev => {
        const next = new Set(prev)
        next.delete(pid)
        return next
      })
    }, 2000)
  }, [fetchData, scheduleTimeout])

  // The open session is being looked at, so its card never reads as just finished.
  useEffect(() => {
    const open = sessions.find((s) => `${s.dirName}/${s.fileName}` === activeSessionKey)
    if (open && newlyCompleted.has(open.sessionId)) acknowledgeCompleted(open.sessionId)
  }, [activeSessionKey, sessions, newlyCompleted, acknowledgeCompleted])

  const handleDeleteSession = useCallback(async (s: ActiveSessionInfo) => {
    if (await onDeleteSession?.(s.dirName, s.fileName)) removeSession(s.sessionId)
  }, [onDeleteSession, removeSession])

  const applyArchive = useSessionArchive()

  const handleArchiveSession = useCallback((s: ActiveSessionInfo) => {
    void applyArchive([s.sessionId], true, `Archived “${sessionTitle(s, sessionNames[s.sessionId])}”`)
  }, [applyArchive, sessionNames])

  const handleUnarchiveSession = useCallback((s: ActiveSessionInfo) => {
    void applyArchive([s.sessionId], false, `Restored “${sessionTitle(s, sessionNames[s.sessionId])}”`)
  }, [applyArchive, sessionNames])

  const handleArchiveSessions = useCallback((toArchive: ActiveSessionInfo[]) => {
    if (toArchive.length === 0) return
    const ids = toArchive.map((s) => s.sessionId)
    void applyArchive(ids, true, `Archived ${ids.length} ${ids.length === 1 ? "session" : "sessions"}`)
  }, [applyArchive])

  const handleResumeSession = useCallback((sessionId: string, cwd: string | undefined, dirName: string) => {
    const { command, args } = getResumeSpawn(agentKindForDirName(dirName), sessionId)
    const id = `resume_${crypto.randomUUID().slice(0, 8)}`
    pty.send({
      type: "spawn",
      id,
      name: `Resume ${sessionId.slice(0, 8)}`,
      command,
      args,
      cwd: cwd ?? undefined,
      metadata: { type: "terminal" },
    })
    // Refresh sessions after a brief delay to pick up any status change
    scheduleTimeout(fetchData, 3000)
  }, [pty, fetchData, scheduleTimeout])

  const sessionStarts = onNewSession && onNewFolder && defaultAgentKind
    ? { onNewSession, onNewFolder, defaultAgentKind }
    : null

  const sessionListProps: SessionListSharedProps = {
    activeSessionKey,
    procBySession,
    killingPids,
    newlyCompleted,
    sessionNames,
    projectNames,
    onSelectSession,
    onKill: canKillAny ? handleKill : undefined,
    onDuplicateSession,
    onDeleteSession: onDeleteSession ? handleDeleteSession : undefined,
    onArchiveSession: handleArchiveSession,
    onUnarchiveSession: handleUnarchiveSession,
    onRenameSession: renameSession,
    onPrefetchSession,
    onResumeSession: canUseTerminal ? handleResumeSession : undefined,
  }

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={searching ? handleSearchKeyDown : undefined}>
      {externalSearch === undefined && <ProjectScopePicker
        className={cn(!isMobile && "electron-drag window-inset-start")}
        options={scopeOptions}
        value={projectScope}
        focused={focusedProject}
        totalSessions={listedUnits.length}
        crewCount={groupCrewsPreferred ? crews.crewOf.size : 0}
        onChange={setProjectScope}
        onRenameProject={renameProject}
        archivableCount={focusedArchivable.length}
        onArchiveIdle={() => handleArchiveSessions(focusedArchivable)}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Search sessions"
          title="Search sessions"
          ref={searchToggleRef}
          aria-pressed={searchShown}
          // Keeps focus in the field, so its blur cannot put it away before this click does.
          onPointerDown={(event) => { if (searchShown) event.preventDefault() }}
          onClick={() => (searchShown ? closeSearch() : setSearchOpen(true))}
          className={cn("shrink-0 text-muted-foreground hover:text-foreground", searchShown && "bg-accent text-foreground")}
        >
          <Search data-icon="inline-start" />
        </Button>
        <SessionListOptions
          loading={loading}
          showArchived={showArchived}
          archivedCount={archivedCount}
          groupCrews={groupCrewsPreferred}
          onToggleGroupCrews={() => setGroupCrews(!groupCrewsPreferred)}
          onToggleShowArchived={() => setShowArchived(!showArchived)}
          onRefresh={() => { hapticMedium(); fetchData() }}
        />
        {headerActions}
      </ProjectScopePicker>}

      {externalSearch === undefined && sessionStarts && (
        <div className="px-2.5 pb-2">
          <NewSessionButton
            {...sessionStarts}
            project={focusedProject
              ? { dirName: focusedProject.dirName, cwd: focusedProject.cwd, label: focusedProjectLabel ?? focusedProject.key }
              : projectAtHand(sessions, activeSessionKey)}
            onNewInStartFolder={onNewInStartFolder}
            creatingSession={creatingSession}
            pickerOpen={newSessionPickerOpen}
            onPickerOpenChange={setNewSessionPickerOpen}
          />
        </div>
      )}

      {externalSearch === undefined && searchShown && (
        <SessionSearchField
          searchQuery={searchQuery}
          searchLoading={pullRequestResults.loading}
          onSearchQueryChange={setSearchQuery}
          onClose={closeSearch}
          onDismiss={() => setSearchOpen(false)}
        />
      )}

      {FilterControl && <FilterControl />}

      <ScrollArea className="flex-1">
        <div className="flex flex-col gap-4 p-2">
          <LiveSessionsFeedback
            fetchError={pullRequestResults.error ?? fetchError}
            showEmpty={!conversationSearch.response?.results.length && filteredSessions.length === 0 && !(pendingSession && showPendingSession)
              && !loading && !pullRequestResults.loading && !fetchError && !pullRequestResults.error}
            searching={searching}
            loading={loading || pullRequestResults.loading}
            sessionCount={pullRequestResults.active ? filteredSessions.length : visibleSessions.length}
            hiddenArchivedCount={hiddenArchivedCount}
            focusedProject={focusedProjectLabel}
            onShowAllProjects={() => setProjectScope(null)}
            filterEmpty={listFilter.key !== null && FilterEmpty ? <FilterEmpty className="min-h-56 px-4 py-8" /> : null}
            onShowArchived={() => setShowArchived(true)}
            onNewSession={sessionStarts ? () => setNewSessionPickerOpen(true) : undefined}
            onNewSessionHere={sessionStarts && focusedProject
              ? () => sessionStarts.onNewSession(focusedProject.dirName, focusedProject.cwd)
              : undefined}
            onRetry={pullRequestResults.error ? pullRequestResults.refresh : fetchData}
          />

          {showAttentionStrip && (
            <AttentionStrip
              items={attention}
              activeSessionKey={activeSessionKey}
              procBySession={procBySession}
              killingPids={killingPids}
              sessionNames={sessionNames}
              projectNames={projectNames}
              onSelectSession={onSelectSession}
              onKill={canKillAny ? handleKill : undefined}
              onResumeSession={canUseTerminal ? handleResumeSession : undefined}
              onPrefetchSession={onPrefetchSession}
            />
          )}

          <SessionCardList
            {...sessionListProps}
            sessions={filteredSessions}
            pendingSession={showPendingSession ? pendingSession : null}
            showProject={projectScope === null}
            groupCrews={groupCrews}
            lineageSessions={visibleSessions}
            memberStatusOf={memberStatusOf}
            older={{
              // The inventory lists the newest sessions, so an empty one has nothing older behind it.
              canLoad: (projectScope === null || Boolean(focusedProject)) && (!older.loaded || older.next !== undefined) && !searching
                && (filteredSessions.length > 0 || !!focusedProject),
              loading: older.loading,
              load: older.load,
            }}
          />

          <ConversationSearchResults response={conversationSearch.response} onSelectSession={onSelectSession} onOpenQuoteSource={onOpenQuoteSource} />
        </div>
      </ScrollArea>
    </div>
  )
})
