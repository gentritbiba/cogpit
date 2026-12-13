import type { OpenSearchQuote } from "@/components/session-search/types"
import type { ReactNode } from "react"
import type { AgentKind } from "@/lib/agents"

/** Delete a session; resolves true once the server has, and a list drops its row only then. */
export type DeleteSession = (dirName: string, fileName: string) => Promise<boolean>

export interface PendingSessionInfo {
  dirName: string
  cwd?: string | null
  firstMessage?: string
}

/** Starts where the server has the person start; "none" where it leaves that to them. */
export type StartInStartFolder = () => Promise<"started" | "none" | "moved-on">

export interface SessionBrowserProps {
  activeSessionKey: string | null
  onSelectSession: (dirName: string, fileName: string) => void
  onOpenQuoteSource?: OpenSearchQuote
  onNewSession?: (dirName: string, cwd?: string) => void
  onNewFolder?: (cwd: string) => void
  onNewInStartFolder?: StartInStartFolder
  defaultAgentKind?: AgentKind
  creatingSession?: boolean
  pendingSession?: PendingSessionInfo | null
  historyProject?: string | null
  externalSearch?: string
  isMobile?: boolean
  onDuplicateSession?: (dirName: string, fileName: string) => void
  onDeleteSession?: DeleteSession
  liveSessionsRefreshRef?: React.MutableRefObject<(() => void) | null>
  onPrefetchSession?: (dirName: string, fileName: string) => void
  /** Desktop-only: closes the list's header row (collapse the sidebar). */
  headerActions?: ReactNode
}
