import { afterEach, describe, expect, it, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Users } from "lucide-react"
import { DesktopOverlays } from "../DesktopOverlays"
import type { DesktopAppShellProps } from "../desktopTypes"
import { FIND_IN_CONVERSATION_EVENT } from "@/components/ChatArea"
import type { CommandPaletteProps } from "@/components/CommandPalette"
import type { useAppContext } from "@/contexts/AppContext"
import type { useSessionContext } from "@/contexts/SessionContext"
import type { EditionMainView } from "@/edition/contract"
import { __installEditionUiForTest, __resetEditionUiForTest } from "@/edition/registry"
import type { MainView } from "@/hooks/useSessionState"
import { showSession } from "@/__tests__/sessionContextMock"

const mocks = vi.hoisted(() => ({
  useAppContext: vi.fn(),
  useSessionContext: vi.fn(),
  useDevices: vi.fn(),
}))

vi.mock("@/contexts/AppContext", () => ({ useAppContext: mocks.useAppContext }))
vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({ useSessionContext: mocks.useSessionContext }))
vi.mock("@/hooks/useDevices", () => ({ useDevices: mocks.useDevices }))

// Keep the real FIND_IN_CONVERSATION_EVENT so this test breaks if the name
// the overlays dispatch ever drifts from the one ChatArea listens for.
vi.mock("@/components/ChatArea", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ChatArea")>()),
  ChatArea: () => null,
}))

vi.mock("@/components/ConfigDialog", () => ({ ConfigDialog: () => null }))
vi.mock("@/components/ProjectSwitcherModal", () => ({ ProjectSwitcherModal: () => null }))
vi.mock("@/components/ThemeSelectorModal", () => ({ ThemeSelectorModal: () => null }))
vi.mock("@/components/KeyboardShortcutsDialog", () => ({
  KeyboardShortcutsDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="shortcuts-dialog" /> : null,
}))

vi.mock("@/components/DevicesDialog", () => ({
  DevicesDialog: ({
    open,
    initialMode,
    onClose,
  }: {
    open: boolean
    initialMode: string
    onClose: () => void
  }) => (
    <div data-testid="devices-dialog" data-open={open}>
      {initialMode}
      <button onClick={onClose}>close devices</button>
    </div>
  ),
}))

// Surface the palette callbacks under test as plain buttons.
vi.mock("@/components/CommandPaletteHost", () => ({
  CommandPaletteHost: (props: CommandPaletteProps) => (
    <div>
      <button onClick={() => props.onOpenDevices?.("manage")}>palette manage devices</button>
      <button onClick={() => props.onOpenDevices?.("add")}>palette add device</button>
      <button onClick={() => props.onCopyResumeCommand?.()}>palette copy resume</button>
      <button onClick={() => props.onFindInConversation?.()}>palette find</button>
      <span data-testid="palette-devices">
        {(props.devices ?? []).map((device) => device.name).join(",")}
      </span>
      <span data-testid="palette-kill-all">{props.onKillAll ? "yes" : "no"}</span>
      {props.extraActions?.map((extra) => <button key={extra.id} onClick={extra.onSelect}>{extra.label}</button>)}
    </div>
  ),
}))

const clipboardWrites: string[] = []
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyToClipboard: (text: string) => {
    clipboardWrites.push(text)
    return Promise.resolve(true)
  },
}))

function setContexts(
  session: { sessionId: string; cwd: string } | null = null,
  mainView: MainView = "sessions",
  extensionViewId: string | null = null,
): void {
  mocks.useAppContext.mockReturnValue({
    state: {
      mainView,
      extensionViewId,
      pendingCwd: null,
      pendingDirName: null,
      dashboardProject: null,
    },
    config: { claudeDir: null, showConfigDialog: false },
    theme: { theme: "dark" },
  } as unknown as ReturnType<typeof useAppContext>)

  showSession(session)
  mocks.useSessionContext.mockReturnValue({
    sessionSource: session ? { dirName: "-workspace-cogpit", fileName: "s.jsonl" } : null,
  } as unknown as ReturnType<typeof useSessionContext>)
}

function makeProps(): Pick<DesktopAppShellProps, "navigation" | "project" | "chrome"> {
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
    },
    project: {
      worktrees: { worktrees: [], loading: false, refetch: vi.fn() },
      processPanel: { addProcess: vi.fn() },
      supportsWorktrees: false,
      hasFileChanges: false,
      currentCwd: "/workspace/cogpit",
      showProjectFiles: false,
      launchTerminalRequest: 0,
      onOpenTerminal: vi.fn(),
      onTogglePreview: vi.fn(),
      onToggleProjectFiles: vi.fn(),
    },
    chrome: {
      commandPaletteOpen: false,
      onCommandPaletteOpenChange: vi.fn(),
      onFocusComposer: vi.fn(),
      onExpandAll: vi.fn(),
      onExpandToolPayloads: vi.fn(),
      onCollapseAll: vi.fn(),
      keyboardShortcutsOpen: false,
      onKeyboardShortcutsOpenChange: vi.fn(),
      onKillAll: vi.fn(),
    },
  } as unknown as Pick<DesktopAppShellProps, "navigation" | "project" | "chrome">
}

describe("DesktopOverlays", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clipboardWrites.length = 0
    setContexts()
    mocks.useDevices.mockReturnValue({ devices: [], activeDeviceId: "local" })
  })

  describe("? opens the keyboard shortcut reference", () => {
    function pressQuestionMark(): void {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "?",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }))
    }

    it("opens the dialog when nothing is being typed into", () => {
      const props = makeProps()
      render(<DesktopOverlays {...props} />)

      pressQuestionMark()

      expect(props.chrome.onKeyboardShortcutsOpenChange).toHaveBeenCalledWith(true)
    })

    it("stays inert while a text field has focus", () => {
      const props = makeProps()
      render(<DesktopOverlays {...props} />)
      const input = document.createElement("input")
      document.body.appendChild(input)
      input.focus()

      pressQuestionMark()

      expect(props.chrome.onKeyboardShortcutsOpenChange).not.toHaveBeenCalled()
      document.body.removeChild(input)
    })

    it("lets the desktop Help menu open it, even while typing", () => {
      const props = makeProps()
      const { unmount } = render(<DesktopOverlays {...props} />)
      const input = document.createElement("input")
      document.body.appendChild(input)
      input.focus()

      window.__cogpitOpenKeyboardShortcuts?.()

      expect(props.chrome.onKeyboardShortcutsOpenChange).toHaveBeenCalledWith(true)
      document.body.removeChild(input)
      unmount()
      expect(window.__cogpitOpenKeyboardShortcuts).toBeUndefined()
    })
  })

  it("opens the devices dialog from the palette so it survives a hidden header switcher", async () => {
    const user = userEvent.setup()
    render(<DesktopOverlays {...makeProps()} />)

    expect(screen.getByTestId("devices-dialog")).toHaveAttribute("data-open", "false")

    await user.click(screen.getByText("palette add device"))
    await waitFor(() => expect(screen.getByTestId("devices-dialog")).toHaveTextContent("add"))
  })

  it("offers every configured device to the palette, local machine first", () => {
    mocks.useDevices.mockReturnValue({
      devices: [{ id: "dev_1", name: "Studio" }],
      activeDeviceId: "dev_1",
    })
    render(<DesktopOverlays {...makeProps()} />)

    expect(screen.getByTestId("palette-devices")).toHaveTextContent("This machine,Studio")
  })

  it("copies the provider resume command for the open session", async () => {
    const user = userEvent.setup()
    setContexts({ sessionId: "abc-123", cwd: "/workspace/cogpit" })
    render(<DesktopOverlays {...makeProps()} />)

    await user.click(screen.getByText("palette copy resume"))

    expect(clipboardWrites).toEqual(["claude --resume abc-123"])
  })

  describe("main views", () => {
    function view(id: string, label: string, available = true): EditionMainView {
      return { id, label, icon: Users, keywords: id, isAvailable: () => available, Component: () => null }
    }

    afterEach(() => __resetEditionUiForTest())

    it("adds only core's Connections to the palette without an edition", () => {
      render(<DesktopOverlays {...makeProps()} />)

      expect(screen.getAllByRole("button", { name: /^Open / }).map((button) => button.textContent?.trim())).toEqual(["Open Connections"])
    })

    it("offers only the views the caller may open", () => {
      __installEditionUiForTest({ mainViews: [view("reports", "Reports"), view("billing", "Billing", false)] })
      render(<DesktopOverlays {...makeProps()} />)

      expect(screen.getByRole("button", { name: "Open Reports" })).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Open Billing" })).not.toBeInTheDocument()
    })

    it("opens a view from the palette, and closes it while it is open", async () => {
      const user = userEvent.setup()
      __installEditionUiForTest({ mainViews: [view("reports", "Reports")] })
      const props = makeProps()
      const { unmount } = render(<DesktopOverlays {...props} />)

      await user.click(screen.getByRole("button", { name: "Open Reports" }))
      expect(props.navigation.panels.openMainView).toHaveBeenCalledWith("reports")
      unmount()

      setContexts(null, "extension", "reports")
      render(<DesktopOverlays {...props} />)
      await user.click(screen.getByRole("button", { name: "Close Reports" }))
      expect(props.navigation.panels.closeMainView).toHaveBeenCalledOnce()
    })
  })

  it("asks the open conversation to show its find bar", async () => {
    const user = userEvent.setup()
    const onFind = vi.fn()
    setContexts({ sessionId: "abc-123", cwd: "/workspace/cogpit" })
    window.addEventListener(FIND_IN_CONVERSATION_EVENT, onFind)
    render(<DesktopOverlays {...makeProps()} />)

    await user.click(screen.getByText("palette find"))

    expect(onFind).toHaveBeenCalled()
    window.removeEventListener(FIND_IN_CONVERSATION_EVENT, onFind)
  })
})
