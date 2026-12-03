import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { Users } from "lucide-react"
import { DesktopWorkspace } from "../DesktopWorkspace"
import type { DesktopAppShellProps } from "../desktopTypes"
import type { ParsedSession } from "../../../../shared/session/types"
import type { useAppContext } from "@/contexts/AppContext"
import type { SessionControls } from "@/contexts/SessionContext"
import type { EditionMainView } from "@/edition/contract"
import { __installEditionUiForTest, __resetEditionUiForTest } from "@/edition/registry"
import type { MainView } from "@/hooks/useSessionState"
import { showSession } from "@/__tests__/sessionContextMock"

const contextMocks = vi.hoisted(() => ({
  useAppContext: vi.fn(),
  useSessionContext: vi.fn(),
}))

vi.mock("@/contexts/AppContext", () => ({
  useAppContext: contextMocks.useAppContext,
}))

vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({
  useSessionContext: contextMocks.useSessionContext,
}))

vi.mock("@/components/session-browser", () => ({
  SessionBrowser: ({ activeSessionKey, headerActions }: { activeSessionKey: string | null; headerActions?: ReactNode }) => (
    <div data-testid="session-browser">
      {headerActions}
      {activeSessionKey ?? "no-session"}
    </div>
  ),
}))

vi.mock("@/components/FloatingChrome", () => ({
  FloatingChrome: ({ showSidebar }: { showSidebar: boolean }) => (
    <div data-testid="floating-chrome">{showSidebar ? "sidebar-on" : "sidebar-off"}</div>
  ),
}))

vi.mock("@/components/AppDock", () => ({
  AppDock: ({ onOpenAgentFiles, onToggleTerminal }: { onOpenAgentFiles: () => void; onToggleTerminal?: () => void }) => (
    <div data-testid="app-dock">
      <button onClick={onOpenAgentFiles}>Dock agent files</button>
      {onToggleTerminal && <button onClick={onToggleTerminal}>Dock terminal</button>}
    </div>
  ),
}))

vi.mock("@/components/Dashboard", () => ({
  Dashboard: () => <div data-testid="dashboard" />,
}))

vi.mock("@/components/ChatArea", () => ({
  ChatArea: () => <div data-testid="chat-area" />,
}))

vi.mock("@/components/StatsPanel", () => ({
  StatsPanel: () => <div data-testid="stats-panel" />,
}))

vi.mock("@/components/home/MissionHome", () => ({
  MissionHome: () => <div data-testid="mission-control" />,
}))

vi.mock("@/components/WorktreePanel", () => ({
  WorktreePanel: () => <div data-testid="worktrees-panel" />,
}))

vi.mock("@/components/FileChangesPanel", () => ({
  FileChangesPanel: () => <div data-testid="file-changes" />,
}))

vi.mock("@/components/TodoProgressPanel", () => ({
  TodoProgressPanel: () => <div data-testid="todo-progress" />,
}))

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div data-testid="resize-handle" />,
}))

vi.mock("@/components/ConfigBrowser", () => ({
  ConfigBrowser: ({ projectPath }: { projectPath: string | null }) => (
    <div data-testid="config-browser">{projectPath ?? "no-project"}</div>
  ),
}))

vi.mock("@/components/PreviewPanel", () => ({
  PreviewPanel: ({ cwd }: { cwd: string }) => <div data-testid="preview-panel">{cwd}</div>,
}))

vi.mock("@/components/ProjectFilesPanel", () => ({
  ProjectFilesPanel: ({ cwd }: { cwd: string }) => <div data-testid="project-files-panel">{cwd}</div>,
}))

function makeSession(overrides: Partial<ParsedSession> = {}): ParsedSession {
  return {
    sessionId: "session-1",
    version: "1.0",
    gitBranch: "",
    cwd: "/workspace/current",
    slug: "test",
    name: "",
    model: "",
    turns: [],
    stats: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      toolCallCounts: {},
      errorCount: 0,
      totalDurationMs: 0,
      turnCount: 0,
    },
    rawMessages: [],
    ...overrides,
  }
}

function setContexts({
  mainView = "sessions",
  extensionViewId = null,
  pendingDirName = null,
  pendingCwd = null,
  session = null,
}: {
  mainView?: MainView
  extensionViewId?: string | null
  pendingDirName?: string | null
  pendingCwd?: string | null
  session?: ParsedSession | null
} = {}): void {
  contextMocks.useAppContext.mockReturnValue({
    state: {
      session: null,
      sessionSource: null,
      pendingDirName,
      pendingCwd,
      searchQuery: "",
      expandAll: false,
      sessionChangeKey: 1,
      currentMemberName: null,
      loadingMember: null,
      mainView,
      extensionViewId,
      configFilePath: null,
      mobileTab: "sessions",
      dashboardProject: null,
    },
    config: { openConfigDialog: vi.fn() },
  } as unknown as ReturnType<typeof useAppContext>)

  showSession(session)
  contextMocks.useSessionContext.mockReturnValue({
    sessionSource: session ? {
      dirName: "-workspace-current",
      fileName: "session-1.jsonl",
      watchOffset: 0, loadId: 1,
    } : null,
    isSubAgentView: false,
    actions: {
      handleOpenQuoteSource: vi.fn(async () => true),
      handleStopSession: vi.fn(async () => {}),
      handleToggleExpandAll: vi.fn(),
      handleLoadSession: vi.fn(),
    },
  } satisfies Partial<SessionControls>)
}

function makeProps(
  overrides: Partial<DesktopAppShellProps> = {},
): DesktopAppShellProps {
  return {
    navigation: {
      panels: {
        showSidebar: true,
        activeWorkspacePanel: null,
        showProjectSwitcher: false,
        showThemeSelector: false,
        handleToggleSidebar: vi.fn(),
        toggleWorkspacePanel: vi.fn(),
        openWorkspacePanel: vi.fn(),
        closeWorkspacePanel: vi.fn(),
        handleToggleConfig: vi.fn(),
        handleToggleMission: vi.fn(),
        openMainView: vi.fn(),
        closeMainView: vi.fn(),
        handleOpenProjectSwitcher: vi.fn(),
        handleCloseProjectSwitcher: vi.fn(),
        handleToggleThemeSelector: vi.fn(),
        handleCloseThemeSelector: vi.fn(),
      },
      actions: {
        handleDashboardSelect: vi.fn(),
        handleGoHome: vi.fn(),
        handleJumpToTurn: vi.fn(),
      },
      handlers: {
        handleDuplicateSessionByPath: vi.fn(),
        handleDuplicateSession: vi.fn(),
        handleDeleteSession: vi.fn(),
        handleLoadSessionScrollAware: vi.fn(),
      },
      creatingSession: false,
      pendingSession: null,
      onStartNewSession: vi.fn(),
      onStartNewSessionWith: vi.fn(),
      newSessionModel: { selectedModel: "", onModelChange: vi.fn(), selectedEffort: "", onEffortChange: vi.fn() },
      onStartNewFolder: vi.fn(),
      onStartInStartFolder: vi.fn(),
      onSelectProject: vi.fn(),
      onOpenPaletteProject: vi.fn(),
      liveSessionsRefreshRef: { current: null },
      onPrefetchSession: vi.fn(),
    },
    sessionView: {
      searchInputRef: { current: null },
      chatInputRef: { current: null },
      teamMembersBar: null,
      activeComposer: <div data-testid="active-composer" />,
      pendingComposer: <div data-testid="pending-composer" />,
      pendingTurns: [],
      todoProgress: null,
      todosExpanded: false,
      onTodosExpandedChange: vi.fn(),
      hasMoreTurns: false,
      isLoadingOlderTurns: false,
      onLoadMoreTurns: vi.fn(),
      onBackToMain: vi.fn(),
      onShowWorkflows: vi.fn(),
      workflowCount: 0,
    },
    project: {
      processPanel: {
        addProcess: vi.fn(),
        handleServersChanged: vi.fn(),
        handleToggleServer: vi.fn(),
      },
      worktrees: { worktrees: [], loading: false, refetch: vi.fn() },
      backgroundAgents: [],
      supportsWorktrees: true,
      hasFileChanges: false,
      currentCwd: undefined,
      showPreview: false,
      showProjectFiles: false,
      projectFilesRoot: undefined,
      projectFilesRequest: null,
      launchTerminalRequest: 0,
      pendingProject: { path: null, dirName: null },
      onOpenTerminal: vi.fn(),
      onToggleIntegratedTerminal: vi.fn(),
      onTogglePreview: vi.fn(),
      onToggleProjectFiles: vi.fn(),
      onCloseRightWorkspace: vi.fn(),
    },
    chrome: {
      backgroundServers: null,
      processPanel: null,
      workflowsPanel: null,
      undoDialog: null,
      branchModal: null,
      killing: false,
      onKillAll: vi.fn(),
      onLogout: vi.fn(),
      commandPaletteOpen: false,
      onCommandPaletteOpenChange: vi.fn(),
      onOpenCommandPalette: vi.fn(),
      onFocusComposer: vi.fn(),
      onExpandAll: vi.fn(),
      onExpandToolPayloads: vi.fn(),
      onCollapseAll: vi.fn(),
      keyboardShortcutsOpen: false,
      onKeyboardShortcutsOpenChange: vi.fn(),
    },
    ...overrides,
  }
}

describe("DesktopWorkspace", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders the fresh SessionContext session when AppContext intentionally omits it", () => {
    setContexts({ session: makeSession() })

    render(<DesktopWorkspace {...makeProps()} />)

    expect(screen.getByTestId("session-browser")).toHaveTextContent("session-1")
    expect(screen.getByTestId("chat-area")).toBeInTheDocument()
    expect(screen.getByTestId("active-composer")).toBeInTheDocument()
  })

  it("gives config precedence and resolves the fresh session cwd", async () => {
    setContexts({ mainView: "config", session: makeSession({ cwd: "/fresh/session" }) })

    render(<DesktopWorkspace {...makeProps()} />)

    expect(await screen.findByTestId("config-browser")).toHaveTextContent("/fresh/session")
    expect(screen.queryByTestId("chat-area")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Mission Control" })).toHaveAttribute("aria-pressed", "false")
  })

  it("opens agent files from the dock", () => {
    setContexts({ session: makeSession() })
    const props = makeProps()

    render(<DesktopWorkspace {...props} />)
    fireEvent.click(screen.getByRole("button", { name: "Dock agent files" }))

    expect(props.navigation.panels.handleToggleConfig).toHaveBeenCalledOnce()
  })

  describe("an edition main view", () => {
    function reportsView(available: boolean): EditionMainView {
      return {
        id: "reports",
        label: "Reports",
        icon: Users,
        keywords: "reports",
        isAvailable: () => available,
        Component: ({ onClose }) => <button onClick={onClose}>Close Reports</button>,
      }
    }

    afterEach(() => __resetEditionUiForTest())

    it("replaces the open session while the caller may open it", () => {
      __installEditionUiForTest({ mainViews: [reportsView(true)] })
      setContexts({ mainView: "extension", extensionViewId: "reports", session: makeSession() })
      const props = makeProps()

      render(<DesktopWorkspace {...props} />)

      screen.getByRole("button", { name: "Close Reports" }).click()
      expect(props.navigation.panels.closeMainView).toHaveBeenCalledOnce()
      expect(screen.queryByTestId("chat-area")).not.toBeInTheDocument()
    })

    it("falls through to the dashboard once the caller may not open it", async () => {
      __installEditionUiForTest({ mainViews: [reportsView(false)] })
      setContexts({ mainView: "extension", extensionViewId: "reports" })

      render(<DesktopWorkspace {...makeProps()} />)

      expect(await screen.findByTestId("mission-control")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Close Reports" })).not.toBeInTheDocument()
    })

    it("falls through to the dashboard when no edition registered it", async () => {
      setContexts({ mainView: "extension", extensionViewId: "reports" })

      render(<DesktopWorkspace {...makeProps()} />)

      expect(await screen.findByTestId("mission-control")).toBeInTheDocument()
    })
  })

  it("renders pending turns and the pending composer before the dashboard", () => {
    setContexts({ pendingDirName: "-workspace-pending", pendingCwd: "/workspace/pending" })
    const props = makeProps()
    props.sessionView.pendingTurns = [<div key="turn" data-testid="pending-turn" />]

    render(<DesktopWorkspace {...props} />)

    expect(screen.getByTestId("pending-turn")).toBeInTheDocument()
    expect(screen.getByTestId("pending-composer")).toBeInTheDocument()
    expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument()
  })

  it("renders Mission Control for the empty home state and folds the sidebar away", async () => {
    setContexts()

    render(<DesktopWorkspace {...makeProps()} />)

    expect(await screen.findByTestId("mission-control")).toBeInTheDocument()
    expect(screen.queryByTestId("session-browser")).not.toBeInTheDocument()
  })

  it("floats the chrome over the main pane and ends the sidebar's header row with a hide button", () => {
    setContexts({ session: makeSession() })
    const props = makeProps()

    render(<DesktopWorkspace {...props} />)

    expect(screen.getByTestId("floating-chrome")).toHaveTextContent("sidebar-on")
    const hide = within(screen.getByTestId("session-browser")).getByRole("button", { name: /Hide sidebar/ })
    fireEvent.click(hide)
    expect(props.navigation.panels.handleToggleSidebar).toHaveBeenCalledOnce()
  })

  it("tells the chrome when the sidebar is hidden", () => {
    setContexts()
    const props = makeProps()
    props.navigation.panels.showSidebar = false

    render(<DesktopWorkspace {...props} />)

    expect(screen.getByTestId("floating-chrome")).toHaveTextContent("sidebar-off")
    expect(screen.queryByRole("button", { name: /Hide sidebar/ })).not.toBeInTheDocument()
  })

  it("removes the permanent session rail when the sidebar is disabled", () => {
    setContexts()
    const props = makeProps()
    props.navigation.panels.showSidebar = false

    render(<DesktopWorkspace {...props} />)

    expect(screen.queryByTestId("session-browser")).not.toBeInTheDocument()
  })

  it("shows one active workspace panel behind the right activity rail", () => {
    setContexts({ session: makeSession() })
    const props = makeProps()
    props.project.currentCwd = "/workspace/current"
    props.project.hasFileChanges = true
    props.navigation.panels.activeWorkspacePanel = "cogpit.file-changes"

    const { rerender } = render(<DesktopWorkspace {...props} />)

    expect(screen.getByRole("button", { name: "Project files" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Worktrees" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "File changes" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Session details" })).toBeInTheDocument()
    expect(screen.getByTestId("file-changes")).toBeInTheDocument()
    expect(screen.queryByTestId("stats-panel")).not.toBeInTheDocument()

    props.navigation.panels.activeWorkspacePanel = "cogpit.session-info"
    rerender(<DesktopWorkspace {...props} />)

    expect(screen.queryByTestId("file-changes")).not.toBeInTheDocument()
    expect(screen.getByTestId("stats-panel")).toBeInTheDocument()
  })

  it("keeps only Mission Control as a top action in the activity rail", async () => {
    setContexts({ mainView: "mission" })
    const props = makeProps()

    render(<DesktopWorkspace {...props} />)

    expect(await screen.findByTestId("mission-control")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Mission Control" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Mission Control" })).toHaveClass("bg-sidebar-primary")
    expect(screen.queryByRole("button", { name: "Agent files" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Plugins" })).not.toBeInTheDocument()
  })

  describe("the rail", () => {
    const view = (id: string, label: string): EditionMainView => ({
      id, label, icon: Users, keywords: id, isAvailable: () => true, Component: () => null,
    })
    const rail = () => screen.getByRole("complementary", { name: "Workspace panels" })

    afterEach(() => {
      __resetEditionUiForTest()
      localStorage.clear()
    })

    it("has a button for core's Connections, which opens and closes it, and none for an edition's views", () => {
      __installEditionUiForTest({ mainViews: [view("reports", "Reports")] })
      setContexts({ session: makeSession() })
      const props = makeProps()
      const { rerender } = render(<DesktopWorkspace {...props} />)
      expect(within(rail()).queryByRole("button", { name: "Reports" })).not.toBeInTheDocument()

      fireEvent.click(within(rail()).getByRole("button", { name: "Connections" }))
      expect(props.navigation.panels.openMainView).toHaveBeenCalledExactlyOnceWith("connections")

      setContexts({ mainView: "extension", extensionViewId: "connections" })
      rerender(<DesktopWorkspace {...props} navigation={{ ...props.navigation }} />)
      const open = within(rail()).getByRole("button", { name: "Connections" })
      expect(open).toHaveAttribute("aria-pressed", "true")
      fireEvent.click(open)
      expect(props.navigation.panels.closeMainView).toHaveBeenCalledOnce()
    })

    it("is labelled in the simple view, without the panels about what a session is made of", () => {
      localStorage.setItem("cogpit:simple-view", "1")
      setContexts({ session: makeSession() })
      const props = makeProps()
      props.project.currentCwd = "/workspace/current"
      props.project.hasFileChanges = true
      // Open from before the simple view was turned on.
      props.navigation.panels.activeWorkspacePanel = "cogpit.worktrees"

      render(<DesktopWorkspace {...props} />)

      expect(within(rail()).getByRole("button", { name: "Mission Control" })).toHaveTextContent("Home")
      expect(within(rail()).getByRole("button", { name: "Connections" })).toHaveTextContent("Connections")
      expect(within(rail()).getByRole("button", { name: "File changes" })).toHaveTextContent("File changes")
      for (const name of ["Worktrees", "Session details", "Scheduled tasks"]) {
        expect(within(rail()).queryByRole("button", { name })).not.toBeInTheDocument()
      }
      expect(screen.queryByTestId("worktrees-panel")).not.toBeInTheDocument()
    })
  })

  it("mounts the app dock in the rail's footer and wires the terminal toggle", () => {
    setContexts({ session: makeSession() })
    const props = makeProps()

    render(<DesktopWorkspace {...props} />)

    const rail = screen.getByRole("complementary", { name: "Workspace panels" })
    expect(within(rail).getByTestId("app-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Dock terminal" }))
    expect(props.project.onToggleIntegratedTerminal).toHaveBeenCalledOnce()
  })

  it("opens worktrees inside the resizable workspace panel", async () => {
    setContexts({ session: makeSession() })
    const props = makeProps()
    props.navigation.panels.activeWorkspacePanel = "cogpit.worktrees"

    render(<DesktopWorkspace {...props} />)

    expect(screen.getByRole("button", { name: "Worktrees" })).toHaveAttribute("aria-pressed", "true")
    expect(await screen.findByTestId("worktrees-panel")).toBeInTheDocument()
    expect(screen.getByTestId("resize-handle")).toBeInTheDocument()
  })

})
