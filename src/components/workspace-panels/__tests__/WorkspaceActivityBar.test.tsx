import { useState, type ReactNode } from "react"
import { Circle } from "lucide-react"
import userEvent from "@testing-library/user-event"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  availableWorkspacePanels,
  WorkspaceActivityBar,
  WorkspacePanelHost,
} from "../WorkspaceActivityBar"
import { builtInWorkspacePlugin } from "../builtInWorkspacePlugin"
import { collectWorkspacePanels } from "@/plugin-api"
import { DesktopWorkspacePanels } from "../DesktopWorkspacePanels"
import type {
  RegisteredWorkspacePanel,
  WorkspacePanelContext,
  WorkspacePanelProps,
} from "@/plugin-api"

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}))

const context: WorkspacePanelContext = {
  sessionId: null,
  sessionChangeKey: 0,
  projectPath: "/repo",
  hasFileChanges: false,
  canAccessHostFiles: true,
  canUseBrowser: true,
  supportsWorktrees: true,
}

function StatefulPanel(_props: WorkspacePanelProps) {
  const [count, setCount] = useState(0)
  return <button onClick={() => setCount((value) => value + 1)}>Count {count}</button>
}

function EmptyPanel(_props: WorkspacePanelProps) {
  return <div>Second panel</div>
}

const panels: RegisteredWorkspacePanel[] = [
  {
    id: "test.first",
    pluginId: "test",
    localId: "first",
    title: "First panel",
    icon: Circle,
    component: StatefulPanel,
    keepAlive: true,
  },
  {
    id: "test.second",
    pluginId: "test",
    localId: "second",
    title: "Second panel",
    icon: Circle,
    component: EmptyPanel,
  },
]

describe("WorkspaceActivityBar", () => {
  it("keeps Crew icon-only alongside Browser even when members need attention", () => {
    const onTogglePanel = vi.fn()
    const crew = { rootId: "root", size: 14, working: 3, needsYou: 2 }
    render(
      <WorkspaceActivityBar
        panels={[
          collectWorkspacePanels([builtInWorkspacePlugin]).find(panel => panel.id === "cogpit.crew")!,
          { ...panels[1], id: "cogpit.browser", title: "Browser" },
        ]}
        context={{ ...context, crew }}
        activePanelId="cogpit.crew"
        onTogglePanel={onTogglePanel}
      />,
    )
    const button = screen.getByRole("button", { name: "Crew", pressed: true })
    expect(button.querySelector("svg")).toBeInTheDocument()
    expect(button.textContent).toBe("")
    expect(screen.getByRole("status", { name: "2 blocked · 3 running" })).toHaveClass("bg-warning")
    fireEvent.click(button)
    expect(onTogglePanel).toHaveBeenCalledWith("cogpit.crew")
    expect(screen.getByRole("button", { name: "Browser" })).toBeInTheDocument()
  })

  it("puts plugins behind Tools and excludes unavailable panels", async () => {
    const user = userEvent.setup()
    const onTogglePanel = vi.fn()
    const filtered = [...panels, { ...panels[1], id: "hidden", title: "Hidden", when: () => false }]
    expect(availableWorkspacePanels(filtered, context)).toHaveLength(2)
    render(<WorkspaceActivityBar panels={filtered} context={context} activePanelId="test.first" onTogglePanel={onTogglePanel} />)
    expect(screen.queryByText("First panel")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Tools" }))
    expect(screen.queryByText("Hidden")).toBeNull()
    expect(await screen.findByText("Close")).toBeInTheDocument()
    await user.click(screen.getByText("Second panel"))
    expect(onTogglePanel).toHaveBeenCalledWith("test.second")
  })

  it("renders the footer slot at the end of the rail, after the panel buttons", () => {
    render(
      <WorkspaceActivityBar
        panels={panels}
        context={context}
        activePanelId={null}
        onTogglePanel={vi.fn()}
        footer={<button>Dock control</button>}
      />,
    )

    const rail = screen.getByRole("complementary", { name: "Workspace panels" })
    const footer = screen.getByRole("button", { name: "Dock control" })
    const lastPanel = screen.getByRole("button", { name: "Tools" })
    expect(rail.lastElementChild).toContainElement(footer)
    expect(lastPanel.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("renders the rail with only a footer", () => {
    render(
      <WorkspaceActivityBar
        panels={[]}
        context={context}
        activePanelId={null}
        onTogglePanel={vi.fn()}
        footer={<button>Dock control</button>}
      />,
    )

    expect(screen.getByRole("complementary", { name: "Workspace panels" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Dock control" })).toBeInTheDocument()
  })

  it("renders nothing with no panels, actions or footer", () => {
    const { container } = render(
      <WorkspaceActivityBar panels={[]} context={context} activePanelId={null} onTogglePanel={vi.fn()} />,
    )

    expect(container).toBeEmptyDOMElement()
  })

  it("keeps opted-in panels mounted while another panel is active", () => {
    const props = {
      panels,
      context,
      onClosePanel: vi.fn(),
    }
    const { rerender } = render(
      <WorkspacePanelHost {...props} activePanelId="test.first" />,
    )

    fireEvent.click(screen.getByRole("button", { name: "Count 0" }))
    rerender(<WorkspacePanelHost {...props} activePanelId="test.second" />)
    expect(screen.getByText("Second panel")).toBeVisible()

    rerender(<WorkspacePanelHost {...props} activePanelId="test.first" />)
    expect(screen.getByRole("button", { name: "Count 1" })).toBeVisible()
  })

  it("keeps opted-in panels mounted in the integrated desktop layout", () => {
    const props = {
      children: <main>Main</main>,
      panels,
      context,
      services: {
        projectFilesRoot: "/repo",
        projectFilesRequest: null,
        backgroundAgents: [],
        searchInputRef: { current: null },
        addProjectContext: vi.fn(), addComposerContext: vi.fn(() => null),
        jumpToTurn: vi.fn(),
        toggleServer: vi.fn(),
        serversChanged: vi.fn(),
        loadSession: vi.fn(),
        worktrees: { worktrees: [], loading: false, refetch: vi.fn() },
        worktreeDirName: "test",
        openWorktreeSession: vi.fn(),
      },
      onClosePanel: vi.fn(),
      onTogglePanel: vi.fn(),
    }
    const { rerender } = render(
      <DesktopWorkspacePanels {...props} activePanel={panels[0]} />,
    )

    fireEvent.click(screen.getByRole("button", { name: "Count 0" }))
    rerender(<DesktopWorkspacePanels {...props} activePanel={panels[1]} />)
    expect(screen.getByText("Second panel")).toBeVisible()

    rerender(<DesktopWorkspacePanels {...props} activePanel={panels[0]} />)
    expect(screen.getByRole("button", { name: "Count 1" })).toBeVisible()
  })
})
