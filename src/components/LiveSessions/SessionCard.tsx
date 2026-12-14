import { memo, useState } from "react"
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  Bot,
  ChevronRight,
  Folder,
  GitBranch,
  Play,
  Users,
  X,
} from "lucide-react"
import { SessionStatusLine, useStatusLinkBoard } from "@/components/board/StatusLink"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProjectFavicon } from "@/components/ProjectFavicon"
import { PullRequestChips } from "@/components/PullRequestChips"
import { SessionContextMenu } from "@/components/SessionContextMenu"
import { SessionBadges } from "@/components/shared/SessionBadges"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { formatRelativeTime } from "@/lib/format"
import { getStatusColor } from "./sessionStatusPresentation"
import { archivedReasonLabel, isUntitledSession, sessionHeadline } from "./sessionListView"
import { describeSessionRow } from "./sessionRowState"
import { SessionPreview } from "./SessionPreview"
import type { SessionRowProps } from "./SessionRow"
import { STATUS_DOT } from "./statusDot"
import { useHoverPrefetch } from "./useHoverPrefetch"
import { CrewFold, CrewToggle } from "./CrewFold"
import type { CrewCounts, MemberStatus } from "./crew"
import type { ActiveSessionInfo } from "./types"
import { getSessionRecencyMs } from "../../../shared/session-ordering"
import { isRecentlyActive } from "@/lib/sessionActivity"

const EMPTY_NAMES: Record<string, string> = {}

type SessionCardProps = SessionRowProps & {
  projectLabel?: string
  /** Where the project's icon comes from; the card falls back to a folder. */
  projectPath?: string
  /**
   * Print the project under the title. On when the list mixes projects, so
   * every card says where it belongs; off when the list is one project, where
   * the preview still names it.
   */
  showProject?: boolean
  /** The dot and timestamp reflect the whole crew, even while collapsed. */
  crew?: CardCrew
  /** For a crew member listed on its own: who started it, in place of the project. */
  lineage?: CardLineage
  sessionNames?: Record<string, string>
  activeSessionKey?: string | null
}

export interface CardCrew {
  members: ActiveSessionInfo[]
  counts: CrewCounts
  statusOf: (member: ActiveSessionInfo) => MemberStatus
  /** When the session or any member last did something. */
  activityAt: string
  open: boolean
  onToggle: () => void
}

export interface CardLineage {
  parentTitle: string
  /** The crew's root, when it is not the parent. */
  rootTitle?: string
  onOpenParent: () => void
}

/** The title and age share a line. Only sessions with extra context need a second one. */
export const SessionCard = memo(function SessionCard({
  session: s,
  projectLabel,
  projectPath,
  showProject,
  isActiveSession,
  proc,
  killingPids,
  isNewlyCompleted,
  customName,
  worktreeName,
  teammateCount,
  teammatesCollapsed,
  onToggleTeammates,
  onSelectSession,
  onKill,
  onDuplicateSession,
  onDeleteSession,
  onArchiveSession,
  onUnarchiveSession,
  onRenameSession,
  onPrefetchSession,
  onResumeSession,
  crew,
  lineage,
  sessionNames = EMPTY_NAMES,
  activeSessionKey = null,
}: SessionCardProps) {
  const {
    isLive,
    isRunning,
    isNativeIdle,
    isDeferred,
    isReadOnly,
    isTeammate,
    isArchived,
    statusLabel,
    dotState,
  } = describeSessionRow(s, proc, isNewlyCompleted)
  const [resuming, setResuming] = useState(false)
  const headline = sessionHeadline(s, customName)
  const untitled = isUntitledSession(s, customName)
  const projectEyebrow = showProject && !lineage ? projectLabel : undefined
  const shownDot = crewDot(crew?.counts, dotState)
  const crewIsAhead = crew !== undefined
    && Date.parse(crew.activityAt) > getSessionRecencyMs(s)
  const archivedLabel = archivedReasonLabel(s.archivedReason)
  const archiveAction = isArchived
    ? onUnarchiveSession && { label: "Restore from archive", icon: ArchiveRestore, run: () => onUnarchiveSession(s) }
    : onArchiveSession && !isRunning && { label: "Archive session", icon: Archive, run: () => onArchiveSession(s) }
  const canResume = isDeferred && Boolean(onResumeSession) && !isReadOnly
  const hasTeamToggle = Boolean(teammateCount) && Boolean(onToggleTeammates)
  const hasPullRequests = Boolean(s.matchedPullRequestNumber) || Boolean(s.pullRequests?.length)
  const hasFooter = canResume || hasTeamToggle || hasPullRequests || crew

  const statusBoard = useStatusLinkBoard(s.sessionId)
  const hasQuickAction = archiveAction || (proc && onKill && isRunning && !isArchived && !isReadOnly)
  const quickActionClass = cn(
    "pointer-events-none absolute right-1 size-7 bg-transparent opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:opacity-100",
    lineage ? "top-5" : "top-0.5 pointer-coarse:top-2",
  )
  const activityAt = crewIsAhead ? crew.activityAt : s.lastActivityAt || s.lastModified

  const { onHoverStart, onHoverEnd } = useHoverPrefetch(
    onPrefetchSession && !isActiveSession
      ? () => onPrefetchSession(s.dirName, s.fileName)
      : undefined,
  )

  const handleResume = () => {
    if (!onResumeSession || resuming) return
    setResuming(true)
    onResumeSession(s.sessionId, s.cwd, s.dirName)
    setTimeout(() => setResuming(false), 3000)
  }

  const card = (
    <div
      data-session-card
      data-archived={isArchived || undefined}
      className={cn(
        "motion-list-item list-row-lazy group relative flex min-w-0 flex-col rounded-md transition-colors [--list-row-size:42px]",
        isActiveSession ? "bg-foreground/[0.09]" : "hover:bg-foreground/[0.045]",
        isArchived && "opacity-60 hover:opacity-100 focus-within:opacity-100",
      )}
    >
      {lineage && (
        <button
          type="button"
          data-crew-lineage
          onClick={lineage.onOpenParent}
          aria-label={`Open ${lineage.parentTitle}, which started this session`}
          className="flex min-w-0 items-center gap-1.5 rounded-t-lg px-2 pl-4 pt-1.5 text-left text-[11px] leading-tight outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowUp className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-foreground/90">{lineage.parentTitle}</span>
          {lineage.rootTitle && (
            <span className="truncate text-muted-foreground">· {lineage.rootTitle}</span>
          )}
        </button>
      )}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center rounded-md has-[[data-session-meta]:empty]:grid-cols-[1rem_1fr]">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-live-session
                data-session-search-item
                onClick={() => onSelectSession(s.dirName, s.fileName)}
                onMouseEnter={onHoverStart}
                onMouseLeave={onHoverEnd}
                onFocus={onHoverStart}
                onBlur={onHoverEnd}
                aria-current={isActiveSession ? "true" : undefined}
                className={cn(
                  "col-span-full row-span-2 row-start-1 grid min-w-0 grid-cols-subgrid grid-rows-subgrid items-center rounded-md py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  lineage ? "pt-0.5" : "pointer-coarse:py-3",
                )}
              />
            }
          >
            <span data-session-headline className="relative col-span-full flex min-w-0 items-center gap-2 pr-2 pl-4 text-[13px] leading-5">
              {shownDot && (
                <span
                  aria-hidden="true"
                  data-status-dot={shownDot}
                  className={cn("absolute left-1 size-1.5 rounded-full", STATUS_DOT[shownDot])}
                />
              )}
              <span className={cn("min-w-0 flex-1 truncate", untitled ? "text-muted-foreground" : isActiveSession ? "font-medium text-foreground" : "text-foreground/90")}>
                {headline}
              </span>
              <time
                dateTime={activityAt}
                data-crew-activity={crewIsAhead || undefined}
                className={cn(
                  "shrink-0 text-[11px] tabular-nums text-muted-foreground",
                  crewIsAhead && isRecentlyActive({ ...s, lastActivityAt: activityAt }) && "text-success",
                  hasQuickAction && "min-w-6 text-right group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
                )}
              >
                {crewIsAhead && <span className="sr-only">crew active </span>}
                {formatRelativeTime(activityAt)}
              </time>
            </span>
            <span data-session-meta className="flex min-w-0 items-center gap-1.5 overflow-hidden pr-1 pl-4 text-[11px] leading-[18px] text-muted-foreground empty:hidden">
              {projectEyebrow && (
                <span data-session-project className="flex min-w-0 shrink-[2] items-center gap-1">
                  <ProjectFavicon
                    projectPath={projectPath}
                    fallback={<Folder className="size-3 shrink-0" aria-hidden="true" />}
                    className="size-3"
                  />
                  <span className="truncate">{projectEyebrow}</span>
                </span>
              )}
              {isLive && !isDeferred && statusLabel && (
                <span
                  data-session-live-state
                  className={cn("truncate", isNativeIdle ? "text-success" : getStatusColor(s.agentStatus, s.agentTerminalReason))}
                >
                  {statusLabel}
                </span>
              )}
              {isDeferred && (
                <Badge variant="outline" className="border-warning/30 bg-warning/10 text-warning">
                  deferred
                </Badge>
              )}
              {isTeammate && (
                <Badge variant="outline">
                  <Bot data-icon="inline-start" />
                  {headline !== s.agentName ? s.agentName : "Agent"}
                </Badge>
              )}
              <SessionBadges access={s.access} />
              {worktreeName && (
                <Badge variant="outline">
                  <GitBranch data-icon="inline-start" />
                  {worktreeName}
                </Badge>
              )}
              {isArchived && (
                <span className="flex items-center gap-1">
                  <Archive className="size-3 shrink-0" aria-label={archivedLabel} role="img" />
                  Archived
                </span>
              )}
            </span>
          </TooltipTrigger>
          <TooltipContent side="right" className="max-w-[320px]">
            <SessionPreview
              session={s}
              proc={proc}
              statusLabel={statusLabel}
              customName={customName}
              worktreeName={worktreeName}
              projectLabel={projectEyebrow ? undefined : projectLabel}
            />
          </TooltipContent>
        </Tooltip>

        {hasFooter && (
          <div className="relative col-start-2 row-start-2 mr-2 flex max-w-60 flex-wrap items-center justify-self-start gap-x-2">
            {s.matchedPullRequestNumber ? (
              <Badge variant="outline" className="px-1">
                Matched #{s.matchedPullRequestNumber}
              </Badge>
            ) : (
              <PullRequestChips pullRequests={s.pullRequests} max={crew || projectEyebrow ? 1 : 2} layout="inline" />
            )}
            {crew && <CrewToggle counts={crew.counts} open={crew.open} onToggle={crew.onToggle} />}
            {hasTeamToggle && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onToggleTeammates?.(s.sessionId)}
                aria-expanded={!teammatesCollapsed}
                aria-label={teammatesCollapsed ? `Show ${teammateCount} team agents` : `Hide ${teammateCount} team agents`}
              >
                <Users data-icon="inline-start" />
                {teammateCount}
                <ChevronRight
                  data-icon="inline-end"
                  className={cn("transition-transform duration-150", !teammatesCollapsed && "rotate-90")}
                />
              </Button>
            )}
            {canResume && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={handleResume}
                disabled={resuming}
                className="text-warning"
                title="Resume to evaluate deferred permission"
                aria-label="Resume to evaluate"
              >
                <Play data-icon="inline-start" />
                Resume
              </Button>
            )}
          </div>
        )}
      </div>
      {statusBoard && <SessionStatusLine board={statusBoard} />}
      {crew?.open && (
        <CrewFold
          host={s}
          members={crew.members}
          statusOf={crew.statusOf}
          sessionNames={sessionNames}
          activeSessionKey={activeSessionKey}
          onSelectSession={onSelectSession}
        />
      )}

      {archiveAction && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={archiveAction.run}
          className={cn(quickActionClass, "text-muted-foreground hover:text-foreground")}
          title={archiveAction.label}
          aria-label={archiveAction.label}
        >
          <archiveAction.icon data-icon="inline-start" />
        </Button>
      )}

      {proc && onKill && isRunning && !isArchived && !isReadOnly && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={(event) => onKill(proc.pid, event)}
          disabled={killingPids.has(proc.pid)}
          className={cn(quickActionClass, "text-destructive")}
          title={`Kill PID ${proc.pid}`}
          aria-label={`Kill process ${proc.pid}`}
        >
          <X data-icon="inline-start" />
        </Button>
      )}
    </div>
  )

  if (onDuplicateSession || onDeleteSession || onRenameSession || onArchiveSession || onUnarchiveSession) {
    return (
      <SessionContextMenu
        sessionLabel={s.slug || s.firstUserMessage?.slice(0, 30) || s.sessionId.slice(0, 12)}
        customName={customName}
        onDuplicate={onDuplicateSession ? () => onDuplicateSession(s.dirName, s.fileName) : undefined}
        onDelete={onDeleteSession ? () => onDeleteSession(s) : undefined}
        onRename={onRenameSession ? (name) => onRenameSession(s.sessionId, name) : undefined}
        onArchive={onArchiveSession && !isArchived ? () => onArchiveSession(s) : undefined}
        onUnarchive={onUnarchiveSession && isArchived ? () => onUnarchiveSession(s) : undefined}
        archiveDisabled={isRunning}
      >
        {card}
      </SessionContextMenu>
    )
  }

  return card
})

/** A crew's root wears the crew's state: someone waiting outranks someone working. */
function crewDot(
  counts: CrewCounts | undefined,
  own: keyof typeof STATUS_DOT | null,
): keyof typeof STATUS_DOT | null {
  if (!counts) return own
  if (counts.needsYou > 0 || own === "attention") return "attention"
  if (counts.working > 0) return "working"
  return own
}
