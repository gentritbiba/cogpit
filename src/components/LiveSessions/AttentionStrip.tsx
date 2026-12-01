import { useEffect, useState } from "react"
import { Play, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { formatRelativeTime, dirNameToPath } from "@/lib/format"
import { getStatusLabel } from "../../../shared/session/sessionStatus"
import { agentKindForDirName } from "@/lib/agents"
import { isExternallyDrivenSession } from "@/lib/sessionControl"
import { useListedPermissions } from "@/hooks/useListedPermissions"
import type { ActiveSessionInfo, RunningProcess } from "./types"
import type { AttentionItem } from "./attentionGroups"
import { sessionTitle, projectGroupKey } from "./sessionListView"
import { SessionPreview } from "./SessionPreview"
import { STATUS_DOT } from "./statusDot"
import { useHoverPrefetch } from "./useHoverPrefetch"

/** Relative time that re-renders every 15s so strip rows stay honest. */
function TimeSince({ iso }: { iso: string }) {
  const [, forceTick] = useState(0)
  useEffect(() => {
    const interval = setInterval(() => forceTick((n) => n + 1), 15_000)
    return () => clearInterval(interval)
  }, [])
  return (
    <span data-relative-time className="shrink-0 text-xs tabular-nums text-muted-foreground">
      {formatRelativeTime(iso)}
    </span>
  )
}

const REASON_CHIP: Record<AttentionItem["reason"], { label: string; className: string }> = {
  permission: { label: "Permission", className: "border-warning/30 bg-warning/10 text-warning" },
  deferred: { label: "Deferred", className: "border-warning/30 bg-warning/10 text-warning" },
  question: { label: "Question", className: "border-warning/30 bg-warning/10 text-warning" },
  prompt: { label: "Input needed", className: "border-warning/30 bg-warning/10 text-warning" },
  plan: { label: "Review plan", className: "border-warning/30 bg-warning/10 text-warning" },
  waiting: { label: "Waiting", className: "border-warning/30 bg-warning/10 text-warning" },
  done: { label: "Done", className: "border-success/30 bg-success/10 text-success" },
  crew: { label: "Waiting", className: "border-warning/30 bg-warning/10 text-warning" },
}

/** A root listed for its crew says how many members wait, instead of a reason of its own. */
function chipFor({ reason, crew }: AttentionItem): { label: string; className: string } {
  const chip = REASON_CHIP[reason]
  return reason === "crew" && crew ? { ...chip, label: `${crew.needsYou} waiting` } : chip
}

/** Row dot per reason. Anything blocked on a human shares the attention dot. */
const REASON_DOT: Record<AttentionItem["reason"], string> = {
  permission: STATUS_DOT.attention,
  deferred: STATUS_DOT.attention,
  waiting: STATUS_DOT.attention,
  question: "bg-warning",
  prompt: "bg-warning",
  plan: "bg-warning",
  done: "bg-success",
  crew: STATUS_DOT.attention,
}

interface StripRowProps {
  session: ActiveSessionInfo
  chip: { label: string; className: string }
  dotClassName: string
  /** When the row's wait began, where that is not the session's own. */
  since?: string
  isActiveSession: boolean
  proc?: RunningProcess
  killingPids: Set<number>
  customName?: string
  projectLabel: string
  onSelect: () => void
  onKill?: (pid: number, e: React.MouseEvent) => void
  onResume?: () => void
  onPrefetch?: () => void
}

function StripRow({
  session: s,
  chip,
  dotClassName,
  since,
  isActiveSession,
  proc,
  killingPids,
  customName,
  projectLabel,
  onSelect,
  onKill,
  onResume,
  onPrefetch,
}: StripRowProps) {
  const isReadOnlySession = isExternallyDrivenSession(agentKindForDirName(s.dirName), proc)
  const statusLabel = isReadOnlySession
    ? "Read-only"
    : getStatusLabel(s.agentStatus, s.agentToolName, s.agentTerminalReason, s.agentPendingAgents) ?? chip.label
  const canResume = Boolean(onResume) && !isReadOnlySession
  const { onHoverStart, onHoverEnd } = useHoverPrefetch(onPrefetch)
  return (
    <div
      className={cn(
        "group relative w-full rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-accent/60",
        isActiveSession && "bg-accent",
      )}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-attention-session
              onClick={onSelect}
              onMouseEnter={onHoverStart}
              onMouseLeave={onHoverEnd}
              onFocus={onHoverStart}
              onBlur={onHoverEnd}
              className={cn(
                "w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                canResume && "pb-7",
              )}
            />
          }
        >
          <span className="flex items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", dotClassName)} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-xs leading-tight text-foreground">
              {sessionTitle(s, customName)}
            </span>
            <Badge variant="outline" className={cn("shrink-0", chip.className)}>
              {isReadOnlySession ? "Read-only" : chip.label}
            </Badge>
            <TimeSince iso={since ?? (s.lastActivityAt || s.lastModified)} />
          </span>
        </TooltipTrigger>
        <TooltipContent side="right" className="max-w-[280px]">
          <SessionPreview session={s} proc={proc} statusLabel={statusLabel} customName={customName} projectLabel={projectLabel} />
        </TooltipContent>
      </Tooltip>

      {canResume && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onResume}
          className="absolute bottom-1 right-1 text-warning"
          aria-label="Resume to evaluate"
        >
          <Play data-icon="inline-start" />
          Resume
        </Button>
      )}
      {proc && onKill && !isReadOnlySession && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={(event) => onKill(proc.pid, event)}
          disabled={killingPids.has(proc.pid)}
          className="absolute right-0 top-0 text-destructive opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
          title={`Kill PID ${proc.pid}`}
          aria-label={`Kill process ${proc.pid}`}
        >
          <X data-icon="inline-start" />
        </Button>
      )}
    </div>
  )
}

interface AttentionStripProps {
  items: readonly AttentionItem[]
  activeSessionKey: string | null
  procBySession: Map<string, RunningProcess>
  killingPids: Set<number>
  sessionNames: Record<string, string>
  projectNames: Record<string, string>
  onSelectSession: (dirName: string, fileName: string) => void
  onKill?: (pid: number, e: React.MouseEvent) => void
  onResumeSession?: (sessionId: string, cwd: string | undefined, dirName: string) => void
  onPrefetchSession?: (dirName: string, fileName: string) => void
}

/**
 * Cross-project triage at the top of the sidebar: the sessions that need the
 * user. The list below stays the browsing surface; this answers "where should
 * I look right now?" at a glance.
 */
export function AttentionStrip({
  items,
  activeSessionKey,
  procBySession,
  killingPids,
  sessionNames,
  projectNames,
  onSelectSession,
  onKill,
  onResumeSession,
  onPrefetchSession,
}: AttentionStripProps) {
  const permissionsOf = useListedPermissions()

  return (
    <div className="flex flex-col gap-1" data-attention-strip>
      <div className="flex items-center gap-1.5 px-0.5">
        <span className={cn("size-1.5 rounded-full", STATUS_DOT.attention)} aria-hidden="true" />
        <span className="text-xs font-medium text-warning">Needs you</span>
        <span className="text-xs tabular-nums text-muted-foreground">{items.length}</span>
      </div>
      {items.map((item) => {
        const { session: s, reason } = item
        const key = `${s.dirName}/${s.fileName}`
        const isActiveSession = activeSessionKey === key
        const permissions = permissionsOf(s.access)
        return (
          <StripRow
            key={key}
            session={s}
            chip={chipFor(item)}
            since={reason === "crew" ? item.crew?.longestWaitSince : undefined}
            dotClassName={REASON_DOT[reason]}
            isActiveSession={isActiveSession}
            proc={procBySession.get(s.sessionId)}
            killingPids={killingPids}
            customName={sessionNames[s.sessionId]}
            projectLabel={projectNames[s.dirName] || projectGroupKey(s.cwd || dirNameToPath(s.dirName))}
            onSelect={() => onSelectSession(s.dirName, s.fileName)}
            onKill={permissions.stop ? onKill : undefined}
            onPrefetch={onPrefetchSession && !isActiveSession
              ? () => onPrefetchSession(s.dirName, s.fileName)
              : undefined}
            onResume={reason === "deferred" && onResumeSession && permissions.send
              ? () => onResumeSession(s.sessionId, s.cwd, s.dirName)
              : undefined}
          />
        )
      })}
    </div>
  )
}
