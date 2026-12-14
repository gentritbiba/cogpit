import { Fragment, useCallback, useMemo, useState, type MouseEvent } from "react"
import { History, Loader2 } from "lucide-react"

import type { PendingSessionInfo } from "@/components/session-browser/types"
import { Button } from "@/components/ui/button"
import { useDeviceScopedKey } from "@/contexts/DevicePaneContext"
import { dirNameToPath, parseWorktreePath } from "@/lib/format"
import { revealSessionById } from "@/lib/revealSession"
import { useListedPermissions } from "@/hooks/useListedPermissions"
import { useLocalStorage } from "@/hooks/useLocalStorage"
import { sortSessionsByRecency } from "../../../shared/session-ordering"

import { countCrew, crewActivityAt, crewSessionTitle, foldCrewRows, type MemberStatus } from "./crew"
import { SessionCard, type CardCrew, type CardLineage } from "./SessionCard"
import { SessionRow, type SessionRowProps } from "./SessionRow"
import { sessionGroupKey, splitTeammates } from "./sessionListView"
import type { ActiveSessionInfo, RunningProcess } from "./types"

/** What the sidebar list needs to render and act on a session. */
export interface SessionListSharedProps {
  activeSessionKey: string | null
  procBySession: Map<string, RunningProcess>
  killingPids: Set<number>
  newlyCompleted: Set<string>
  sessionNames: Record<string, string>
  projectNames: Record<string, string>
  onSelectSession: (dirName: string, fileName: string) => void
  onKill?: (pid: number, event: MouseEvent) => void
  onDuplicateSession?: (dirName: string, fileName: string) => void
  onDeleteSession?: (session: ActiveSessionInfo) => void
  onArchiveSession?: (session: ActiveSessionInfo) => void
  onUnarchiveSession?: (session: ActiveSessionInfo) => void
  onRenameSession?: (sessionId: string, name: string) => void
  onPrefetchSession?: (dirName: string, fileName: string) => void
  onResumeSession?: (sessionId: string, cwd: string | undefined, dirName: string) => void
}

type SessionCardListProps = SessionListSharedProps & {
  sessions: ActiveSessionInfo[]
  pendingSession?: PendingSessionInfo | null
  older: { canLoad: boolean; loading: boolean; load: () => void }
  /** Name each card's project; on when the list mixes projects. */
  showProject?: boolean
  /** Fold each crew under the session that started it; off lists every session on its own. */
  groupCrews?: boolean
  /** Every listed session, to name a member's parent and root when they are not in this list. */
  lineageSessions?: readonly ActiveSessionInfo[]
  /** What a crew member is doing. */
  memberStatusOf?: (member: ActiveSessionInfo) => MemberStatus
}

const DONE: MemberStatus = { state: "done" }

/** One newest-first list, with each crew positioned by its most recent activity. */
export function SessionCardList({
  sessions,
  pendingSession,
  older,
  showProject,
  groupCrews = true,
  lineageSessions,
  memberStatusOf = () => DONE,
  activeSessionKey,
  procBySession,
  killingPids,
  newlyCompleted,
  sessionNames,
  projectNames,
  onSelectSession,
  onKill,
  onDuplicateSession,
  onDeleteSession,
  onArchiveSession,
  onUnarchiveSession,
  onRenameSession,
  onPrefetchSession,
  onResumeSession,
}: SessionCardListProps) {
  const permissionsOf = useListedPermissions()
  const ordered = useMemo(() => {
    const folded = groupCrews ? foldCrewRows(sessions) : { topLevel: sessions, crewOf: new Map<string, ActiveSessionInfo[]>() }
    const split = splitTeammates(folded.topLevel)
    const activityAt = (s: ActiveSessionInfo) => {
      const members = folded.crewOf.get(s.sessionId)
      return members ? crewActivityAt(s, members) : s.lastActivityAt || s.lastModified
    }
    const placed = new Map(split.topLevelSessions.map((s) => [{ ...s, lastActivityAt: activityAt(s) }, s]))
    const topLevelSessions = sortSessionsByRecency([...placed.keys()]).map((key) => placed.get(key)!)
    return { topLevelSessions, teammatesByLead: split.teammatesByLead, crewOf: folded.crewOf }
  }, [sessions, groupCrews])
  // While the pointer is over the list its order holds still; rows still update in place.
  const [frozen, setFrozen] = useState<Set<string> | null>(null)
  const shown = useMemo(() => {
    if (!frozen) return ordered.topLevelSessions
    const byKey = new Map(ordered.topLevelSessions.map((session) => [sessionKey(session), session]))
    const held = [...frozen].filter((key) => byKey.has(key))
    let index = 0
    return ordered.topLevelSessions.map((session) =>
      frozen.has(sessionKey(session)) ? byKey.get(held[index++])! : session,
    )
  }, [ordered, frozen])
  const [openCrews, setOpenCrews] = useLocalStorage<string[]>(useDeviceScopedKey("live-sessions-open-crews"), [])
  const { teammatesByLead, crewOf } = ordered
  const openCrewIds = useMemo(() => new Set(Array.isArray(openCrews) ? openCrews : []), [openCrews])
  const toggleCrew = useCallback((rootId: string) => {
    setOpenCrews((current) => {
      const open = Array.isArray(current) ? current : []
      return open.includes(rootId) ? open.filter((id) => id !== rootId) : [...open, rootId]
    })
  }, [setOpenCrews])
  const knownById = useMemo(
    () => new Map([...(lineageSessions ?? []), ...sessions].map((s) => [s.sessionId, s])),
    [lineageSessions, sessions],
  )
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(new Set())
  const toggleTeam = useCallback((leadId: string) => {
    setCollapsedTeams((previous) => {
      const next = new Set(previous)
      if (next.has(leadId)) next.delete(leadId)
      else next.add(leadId)
      return next
    })
  }, [])

  const rowProps = (session: ActiveSessionInfo): SessionRowProps => {
    const permissions = permissionsOf(session.access)
    return {
      session,
      isActiveSession: activeSessionKey === sessionKey(session),
      proc: procBySession.get(session.sessionId),
      killingPids,
      isNewlyCompleted: newlyCompleted.has(session.sessionId),
      customName: sessionNames[session.sessionId],
      onSelectSession,
      onKill: permissions.stop ? onKill : undefined,
      onDuplicateSession,
      onDeleteSession: permissions.delete ? onDeleteSession : undefined,
      onArchiveSession: permissions.archive ? onArchiveSession : undefined,
      onUnarchiveSession: permissions.archive ? onUnarchiveSession : undefined,
      onRenameSession,
      onPrefetchSession,
      onResumeSession: permissions.send ? onResumeSession : undefined,
    }
  }

  return (
    <div
      className="flex flex-col gap-0.5"
      data-session-card-list
      onPointerEnter={() => setFrozen(new Set(ordered.topLevelSessions.map(sessionKey)))}
      onPointerLeave={() => setFrozen(null)}
    >
      {pendingSession && <PendingSessionRow firstMessage={pendingSession.firstMessage} />}
      {shown.map((session) => {
        const key = sessionKey(session)
        const path = session.cwd ?? dirNameToPath(session.dirName)
        const worktree = parseWorktreePath(path)
        const projectLabel = projectNames[session.dirName] ?? sessionGroupKey(session)
        const teammates = teammatesByLead.get(session.sessionId)
        const collapsed = collapsedTeams.has(session.sessionId)
        const members = crewOf.get(session.sessionId)
        const crew: CardCrew | undefined = members && {
          members,
          counts: countCrew(members, memberStatusOf),
          statusOf: memberStatusOf,
          activityAt: crewActivityAt(session, members),
          open: openCrewIds.has(session.sessionId),
          onToggle: () => toggleCrew(session.sessionId),
        }
        // Cards are memoized: only a crew card needs the open session and the names its members show.
        const card = (
          <SessionCard
            {...rowProps(session)}
            worktreeName={worktree?.worktreeName}
            projectLabel={projectLabel}
            projectPath={worktree?.parentPath ?? path}
            showProject={showProject}
            teammateCount={teammates?.length}
            teammatesCollapsed={teammates ? collapsed : undefined}
            onToggleTeammates={teammates ? toggleTeam : undefined}
            crew={crew}
            lineage={lineageOf(session, knownById, sessionNames, onSelectSession)}
            sessionNames={crew ? sessionNames : undefined}
            activeSessionKey={crew ? activeSessionKey : undefined}
          />
        )
        return (
          <Fragment key={key}>
            {teammates && !collapsed ? (
              <div className="flex flex-col gap-px">
                {card}
                <div className="ml-3 flex flex-col gap-px border-l pl-1">
                  {teammates.map((teammate) => (
                    <SessionRow key={sessionKey(teammate)} {...rowProps(teammate)} />
                  ))}
                </div>
              </div>
            ) : card}
          </Fragment>
        )
      })}
      {older.canLoad && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={older.load}
          disabled={older.loading}
          className="justify-start text-muted-foreground"
        >
          {older.loading
            ? <Loader2 data-icon="inline-start" className="animate-spin" />
            : <History data-icon="inline-start" />}
          Load older sessions
        </Button>
      )}
    </div>
  )
}

/** For a crew member listed on its own: who started it, and the crew's root when that is someone else. */
function lineageOf(
  session: ActiveSessionInfo,
  knownById: ReadonlyMap<string, ActiveSessionInfo>,
  sessionNames: Record<string, string>,
  onSelectSession: (dirName: string, fileName: string) => void,
): CardLineage | undefined {
  const crew = session.crew
  if (!crew) return undefined
  const parentTitle = crewSessionTitle(crew.parentId, knownById, sessionNames) ?? crew.parentTitle ?? "Another session"
  const rootTitle = crew.rootId === crew.parentId
    ? undefined
    : crewSessionTitle(crew.rootId, knownById, sessionNames) ?? crew.rootTitle
  const parent = knownById.get(crew.parentId)
  return {
    parentTitle,
    ...(rootTitle && rootTitle !== parentTitle && { rootTitle }),
    onOpenParent: parent
      ? () => onSelectSession(parent.dirName, parent.fileName)
      : () => void revealSessionById(crew.parentId),
  }
}

function PendingSessionRow({ firstMessage }: { firstMessage?: string }) {
  return (
    <div className="motion-enter relative flex w-full items-center gap-1.5 rounded-lg bg-accent px-2.5 py-2 text-left">
      <Loader2 className="size-3 shrink-0 animate-spin text-info" />
      <span className="flex-1 truncate text-sm leading-tight text-foreground">
        {firstMessage || "New session"}
      </span>
    </div>
  )
}

function sessionKey(session: ActiveSessionInfo): string {
  return `${session.dirName}/${session.fileName}`
}
