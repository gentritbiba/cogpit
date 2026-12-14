import { memo, useMemo, useState, type ComponentProps } from "react"
import { ChevronRight, Workflow as WorkflowIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CrewParentPill } from "@/components/CrewParentPill"
import { SessionTitle } from "@/components/SessionTitle"
import { ShareButton } from "@/components/ShareButton"
import { sessionHeadline, isUntitledSession } from "@/components/LiveSessions/sessionListView"
import { useOpenSession, useSessionControls } from "@/contexts/SessionContext"
import { useSessionInventoryOptional } from "@/contexts/SessionInventoryContext"
import { useEditionUi } from "@/edition/hooks"
import { useCopyWithFeedback } from "@/hooks/useCopyWithFeedback"
import { useInboxSync } from "@/hooks/useInboxSync"
import { useSessionArchiveToggle } from "@/hooks/useSessionArchive"
import { useSessionNames } from "@/hooks/useSessionNames"
import { useStopSession } from "@/hooks/useStopSession"
import { useCan } from "@/hooks/useCapability"
import { parseSubAgentPath } from "@/lib/format"
import { agentKindForDirName, capabilitiesFor, getResumeCommand } from "@/lib/agents"
import { extractPullRequests, mergePullRequests, type SessionPullRequest } from "../../shared/session/prLinks"

type OpenSessionTitleProps = Omit<ComponentProps<typeof SessionTitle>, "session" | "pullRequests" | "onStopSession"> & {
  scannedPullRequests: SessionPullRequest[] | undefined
}

/** The title's menu shows the session as it streams; the chrome around it does not re-render with it. */
function OpenSessionTitle({ scannedPullRequests, ...title }: OpenSessionTitleProps) {
  const session = useOpenSession((open) => open)
  const onStopSession = useStopSession()
  const turns = session?.turns
  const pullRequests = useMemo(
    () => mergePullRequests(extractPullRequests(turns ?? []), scannedPullRequests),
    [turns, scannedPullRequests],
  )
  return session && <SessionTitle session={session} pullRequests={pullRequests} onStopSession={onStopSession} {...title} />
}

interface SessionHeaderProps {
  creatingSession: boolean
  onNewSession: (dirName: string, cwd?: string) => void
  onDuplicateSession?: () => void
  onOpenTerminal?: () => void
  onBackToMain?: () => void
  onShowWorkflows?: () => void
  workflowCount?: number
  /** Receives the element the sticky prompt renders into, between the title and the session's actions. */
  promptSlotRef?: (element: HTMLElement | null) => void
  /** Off on views that are not the conversation, where the open session's line would describe something else. */
  showSession?: boolean
}

export const SessionHeader = memo(function SessionHeader({
  creatingSession,
  onNewSession,
  onDuplicateSession,
  onOpenTerminal,
  onBackToMain,
  onShowWorkflows,
  workflowCount,
  promptSlotRef,
  showSession = true,
}: SessionHeaderProps) {
  const can = useCan()
  const { sessionSource, isLive, permissions, actions } = useSessionControls()
  const openId = useOpenSession((open) => open?.sessionId ?? null)
  const sessionId = showSession ? openId : null
  const sessionCwd = useOpenSession((open) => open?.cwd)
  const sessionSlug = useOpenSession((open) => open?.slug)
  const inventory = useSessionInventoryOptional()
  const { names: sessionNames } = useSessionNames()
  const { SessionHeaderActions } = useEditionUi()
  useInboxSync()
  const [shareOpen, setShareOpen] = useState(false)
  const [cmdCopied, copyCmd] = useCopyWithFeedback()

  const listed = inventory?.sessions.find(
    (candidate) => candidate.sessionId === sessionId,
  )
  const archiveToggle = useSessionArchiveToggle(sessionId ?? "", isLive, permissions.archive)
  const isSubAgent = sessionSource ? parseSubAgentPath(sessionSource.fileName) !== null : false
  const agentKind = sessionSource?.agentKind ?? agentKindForDirName(sessionSource?.dirName ?? null)
  const canShare = capabilitiesFor(agentKind).sharing && can("share")
  const customName = sessionId !== null ? sessionNames[sessionId] : undefined
  const title = sessionId !== null && (listed && !isUntitledSession(listed, customName)
    ? sessionHeadline(listed, customName)
    : customName || sessionSlug || sessionId.slice(0, 8))

  function handleCopyResumeCmd(): void {
    if (sessionId === null) return
    copyCmd(getResumeCommand(agentKind, sessionId, sessionCwd))
  }

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <div className="flex min-w-0 shrink items-center gap-0.5">
        {sessionId !== null && isSubAgent && onBackToMain && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onBackToMain}
            className="h-8 shrink-0 rounded-lg px-2 text-xs text-muted-foreground"
          >
            <ChevronRight className="size-3 rotate-180" />
            Main
          </Button>
        )}

        {title && (
          <OpenSessionTitle
            sessionSource={sessionSource}
            title={title}
            isLive={isLive}
            scannedPullRequests={listed?.pullRequests}
            copied={cmdCopied}
            creatingSession={creatingSession}
            onCopyResume={handleCopyResumeCmd}
            onNewSession={onNewSession}
            onDuplicateSession={onDuplicateSession}
            onOpenTerminal={onOpenTerminal}
            onShare={canShare ? () => setShareOpen(true) : undefined}
            onHandoff={!isSubAgent && permissions.send ? actions.handleProviderHandoff : undefined}
            archive={isSubAgent ? null : archiveToggle}
          />
        )}

        {sessionId !== null && !isSubAgent && <CrewParentPill sessionId={sessionId} />}

        {sessionId !== null && onShowWorkflows && (workflowCount ?? 0) > 0 && (
          <Button
            variant="ghost"
            size="xs"
            className="h-8 shrink-0 gap-1 rounded-lg px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onShowWorkflows}
          >
            <WorkflowIcon className="size-3" />
            <span className="max-xl:sr-only">Workflows</span>
            <Badge variant="outline" className="h-4 min-w-4 justify-center px-1 text-[9px] font-semibold">
              {workflowCount}
            </Badge>
          </Button>
        )}
      </div>

      <div
        ref={promptSlotRef}
        className="flex min-w-16 flex-1 justify-end overflow-hidden empty:hidden"
      />

      <div className="ml-auto flex shrink-0 items-center gap-1 empty:hidden">
        {sessionId !== null && canShare && (
          <ShareButton sessionId={sessionId} open={shareOpen} onOpenChange={setShareOpen} />
        )}
        {sessionId !== null && !isSubAgent && SessionHeaderActions && (
          <SessionHeaderActions sessionId={sessionId} />
        )}
      </div>
    </div>
  )
})
