import type { HomeModelControls, HomeStart } from "@/components/home/HomeComposer"
import type {
  Dispatch,
  MutableRefObject,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react"
import type { ChatInputHandle } from "@/components/ChatInput"
import type { PendingSessionInfo, StartInStartFolder } from "@/components/session-browser/types"
import type { BgAgent } from "@/hooks/useBackgroundAgents"
import type { useAppHandlers } from "@/hooks/useAppHandlers"
import type { usePanelState } from "@/hooks/usePanelState"
import type { useProcessPanel } from "@/hooks/useProcessPanel"
import type { useSessionActions } from "@/hooks/useSessionActions"
import type { TodoProgress } from "@/hooks/useTodoProgress"
import type { useWorktrees } from "@/hooks/useWorktrees"
import type { BuiltInEditorRequest, ProjectRef } from "@/lib/fileOpener"

export type DesktopPanels = Pick<
  ReturnType<typeof usePanelState>,
  | "showSidebar"
  | "activeWorkspacePanel"
  | "showProjectSwitcher"
  | "showThemeSelector"
  | "handleToggleSidebar"
  | "toggleWorkspacePanel"
  | "openWorkspacePanel"
  | "closeWorkspacePanel"
  | "handleToggleConfig"
  | "handleToggleMission"
  | "openMainView"
  | "closeMainView"
  | "handleOpenProjectSwitcher"
  | "handleCloseProjectSwitcher"
  | "handleToggleThemeSelector"
  | "handleCloseThemeSelector"
>

export type DesktopSessionActions = Pick<
  ReturnType<typeof useSessionActions>,
  | "handleDashboardSelect"
  | "handleGoHome"
  | "handleJumpToTurn"
>

export type DesktopAppHandlers = Pick<
  ReturnType<typeof useAppHandlers>,
  | "handleDuplicateSessionByPath"
  | "handleDuplicateSession"
  | "handleDeleteSession"
  | "handleLoadSessionScrollAware"
>

export type DesktopProcessPanel = Pick<
  ReturnType<typeof useProcessPanel>,
  "addProcess" | "handleServersChanged" | "handleToggleServer"
>

export type DesktopWorktrees = Pick<
  ReturnType<typeof useWorktrees>,
  "worktrees" | "loading" | "refetch"
>

/** How both shells start sessions and move between projects. */
export interface SessionStartNavigation {
  creatingSession: boolean
  pendingSession: PendingSessionInfo | null
  onStartNewSession: (dirName: string, cwd?: string) => void
  onStartNewSessionWith: HomeStart["onStart"]
  newSessionModel: HomeModelControls
  onStartNewFolder: (cwd: string) => void
  onStartInStartFolder: StartInStartFolder
  onSelectProject: (dirName: string | null) => void
  liveSessionsRefreshRef: MutableRefObject<(() => void) | null>
  onPrefetchSession: (dirName: string, fileName: string) => void
}

export interface DesktopNavigation extends SessionStartNavigation {
  panels: DesktopPanels
  actions: DesktopSessionActions
  handlers: DesktopAppHandlers
  onOpenPaletteProject: (dirName: string) => void
}

export interface DesktopSessionView {
  searchInputRef: RefObject<HTMLInputElement | null>
  chatInputRef: RefObject<ChatInputHandle | null>
  teamMembersBar: ReactNode
  activeComposer: ReactNode
  pendingComposer: ReactNode
  pendingTurns: ReactNode[]
  todoProgress: TodoProgress | null
  todosExpanded: boolean
  onTodosExpandedChange: (expanded: boolean) => void
  hasMoreTurns: boolean
  isLoadingOlderTurns: boolean
  onLoadMoreTurns: () => void
  onBackToMain: () => void
  onShowWorkflows: () => void
  workflowCount: number
}

export interface DesktopProject {
  processPanel: DesktopProcessPanel
  worktrees: DesktopWorktrees
  backgroundAgents: BgAgent[]
  supportsWorktrees: boolean
  hasFileChanges: boolean
  currentCwd: string | undefined
  showPreview: boolean
  showProjectFiles: boolean
  /** Directory the file workspace browses; absent when it is closed. */
  projectFilesRoot: string | undefined
  projectFilesRequest: BuiltInEditorRequest | null
  launchTerminalRequest: number
  /** Project a pending (not yet started) session would run in. */
  pendingProject: ProjectRef
  onOpenTerminal: () => void
  onToggleIntegratedTerminal: () => void
  onTogglePreview: () => void
  onToggleProjectFiles: () => void
  onCloseRightWorkspace: () => void
}

export interface DesktopChrome {
  backgroundServers: ReactNode
  processPanel: ReactNode
  workflowsPanel: ReactNode
  undoDialog: ReactNode
  branchModal: ReactNode
  killing: boolean
  onKillAll: () => void
  commandPaletteOpen: boolean
  onCommandPaletteOpenChange: Dispatch<SetStateAction<boolean>>
  onOpenCommandPalette: () => void
  onFocusComposer: () => void
  onExpandAll: () => void
  onExpandToolPayloads: () => void
  onCollapseAll: () => void
  keyboardShortcutsOpen: boolean
  onKeyboardShortcutsOpenChange: Dispatch<SetStateAction<boolean>>
  onLogout: () => void
}

export interface DesktopAppShellProps {
  navigation: DesktopNavigation
  sessionView: DesktopSessionView
  project: DesktopProject
  chrome: DesktopChrome
}
