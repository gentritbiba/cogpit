import { memo } from "react"
import { LiveSessions } from "@/components/LiveSessions"
import { cn } from "@/lib/utils"
import type { SessionBrowserProps } from "./types"

export const SessionBrowser = memo(function SessionBrowser({
  activeSessionKey,
  onSelectSession,
  onOpenQuoteSource,
  onNewSession,
  onNewFolder,
  onNewInStartFolder,
  defaultAgentKind,
  creatingSession,
  isMobile,
  historyProject,
  externalSearch,
  onDuplicateSession,
  onDeleteSession,
  pendingSession,
  liveSessionsRefreshRef,
  onPrefetchSession,
  headerActions,
}: SessionBrowserProps): React.ReactElement {
  return (
    <aside
      className={cn(
        "flex h-full shrink-0 flex-col bg-sidebar",
        isMobile || historyProject !== undefined ? "w-full" : "w-80",
      )}
      aria-label="Session browser"
    >
      <LiveSessions
        historyProject={historyProject} externalSearch={externalSearch}
        activeSessionKey={activeSessionKey}
        onSelectSession={onSelectSession}
        onOpenQuoteSource={onOpenQuoteSource}
        onDuplicateSession={onDuplicateSession}
        onDeleteSession={onDeleteSession}
        onNewSession={onNewSession}
        onNewFolder={onNewFolder}
        onNewInStartFolder={onNewInStartFolder}
        defaultAgentKind={defaultAgentKind}
        creatingSession={creatingSession}
        pendingSession={pendingSession}
        refreshRef={liveSessionsRefreshRef}
        onPrefetchSession={onPrefetchSession}
        headerActions={headerActions}
      />
    </aside>
  )
})
