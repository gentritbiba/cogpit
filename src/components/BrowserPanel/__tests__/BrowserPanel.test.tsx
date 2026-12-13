import type { ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BrowserTargetProvider, WatchBrowser } from "../WatchBrowser"
import { BrowserPanel } from "@/components/BrowserPanel"
import { InSession } from "@/__tests__/InSession"
import type { UseBrowserSessions } from "@/hooks/useBrowserSessions"
import type { BrowserFrame, BrowserSocketStatus, UseBrowserSocket } from "@/hooks/useBrowserSocket"
import type { WorkspacePanelContext } from "@/plugin-api"
import type { BrowserClientMessage, BrowserTab } from "../../../../shared/browser/protocol"
import type { BrowserSessionInfo, BrowserSkillTarget } from "../../../../shared/browser/types"
import { AGENT_KINDS } from "../../../../shared/session/agent-descriptors"
import type { ToolCall, Turn } from "../../../../shared/session/types"
import { type SessionView, EMPTY_SESSION_DIGEST } from "../../../../shared/session/sessionDigest"

vi.mock("@/hooks/useBrowserSessions", () => ({
  useBrowserSessions: (enabled: boolean) => sessionsDouble(enabled),
}))
vi.mock("@/hooks/useBrowserSocket", async (importOriginal) => ({
  // `releaseFrame` stays real: the viewport frees the frames it is handed.
  ...(await importOriginal<typeof import("@/hooks/useBrowserSocket")>()),
  useBrowserSocket: (session: string | null) => socketDouble(session),
}))
// Wrapped in the same memo the panel relies on, so a re-render here means the
// panel handed the bar something new — the frame path must not do that.
vi.mock("@/components/BrowserPanel/BrowserSessionBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/BrowserPanel/BrowserSessionBar")>()
  const { createElement, memo } = await import("react")
  return {
    ...actual,
    BrowserSessionBar: memo((props: ComponentProps<typeof actual.BrowserSessionBar>) => {
      sessionBarRenders += 1
      return createElement(actual.BrowserSessionBar, props)
    }),
  }
})

// ── Hook doubles ─────────────────────────────────────────────────────────

const send = vi.fn<(message: BrowserClientMessage) => void>()
/** Labels come from the server, so the panel never spells a CLI itself. */
const SKILL_TARGETS: BrowserSkillTarget[] = [
  { kind: AGENT_KINDS[0], label: "First CLI", configRoot: "/home/me/.first", installed: true, automatic: true },
  { kind: AGENT_KINDS[1], label: "Second CLI", configRoot: "/home/me/.second", installed: false, automatic: false },
]
const installSkill = vi.fn(async () => ({ ok: true as const, paths: ["/home/me/.second/skills/cogpit"] }))
const readSkillTargets = vi.fn(async () => ({ ok: true as const, targets: SKILL_TARGETS }))
const remove = vi.fn(async () => ({ ok: true as const }))
const setArchived = vi.fn(async (_name: string, _archived: boolean) => ({ ok: true as const }))
const stop = vi.fn(async () => ({ ok: true as const }))
const noop = vi.fn(async () => ({ ok: true as const }))
const refreshList = vi.fn(async () => {})
const closePanel = vi.fn()
const socketSessions: (string | null)[] = []

let installed = true
let browsers: BrowserSessionInfo[] = []
let socketState: "not-installed" | "stopped" | "connecting" | "live" = "live"
let socketStatus: BrowserSocketStatus = "connected"
let socketError: string | null = null
let listError: string | null = null
/** Whether a poll has ever brought the browser list back. */
let listRead = true
let lastFrameAt: number | null = null
let frame: BrowserFrame | null = null
let tabs: BrowserTab[] = []
let page: UseBrowserSocket["page"] = null
let pageGeneration = 0
let sessionBarRenders = 0

function sessionsDouble(enabled: boolean): UseBrowserSessions {
  return {
    status: enabled && listRead
      ? { installed, binaryPath: installed ? "/usr/local/bin/agent-browser" : null, sessions: browsers }
      : null,
    error: listError,
    refresh: refreshList,
    create: noop,
    remove,
    stop,
    setArchived,
    readSkillTargets,
    installSkill,
  }
}

function socketDouble(session: string | null): UseBrowserSocket {
  socketSessions.push(session)
  return {
    status: session === null ? "idle" : socketStatus,
    state: session === null ? null : { type: "status", state: socketState, session },
    page,
    tabs,
    owner: "shared",
    followed: null,
    frame,
    lastFrameAt,
    pageGeneration,
    error: socketError,
    send,
  }
}

function frameOf(ts: number, drawnFor: UseBrowserSocket["page"] = null, generation = 0): BrowserFrame {
  return {
    page: drawnFor,
    pageGeneration: generation,
    bitmap: { close: () => {} } as unknown as ImageBitmap,
    header: {
      deviceWidth: 1280,
      deviceHeight: 720,
      pageScaleFactor: 1,
      offsetTop: 0,
      scrollOffsetX: 0,
      scrollOffsetY: 0,
      targetId: "target-1",
      ts,
    },
  }
}

// ── Fixtures ─────────────────────────────────────────────────────────────

function browserOf(overrides: Partial<BrowserSessionInfo> = {}): BrowserSessionInfo {
  return {
    name: "default",
    isDefault: true,
    running: true,
    note: null,
    createdAt: null,
    lastUsedAt: null,
    lastUrl: null,
    driverSessionId: null,
    ...overrides,
  }
}

const WORK = browserOf({ name: "work", isDefault: false })
const SHOP = browserOf({ name: "shop", isDefault: false })

function sessionDriving(command: string, done = true): SessionView {
  const call: ToolCall = {
    id: "tool-1",
    name: "Bash",
    input: { command },
    result: done ? "ok" : null,
    isError: false,
    timestamp: "2026-09-06T10:00:00.000Z",
  }
  const turn: Turn = {
    id: "turn-1",
    userMessage: null,
    contentBlocks: [],
    thinking: [],
    assistantText: [],
    toolCalls: [call],
    subAgentActivity: [],
    timestamp: "2026-09-06T10:00:00.000Z",
    durationMs: null,
    tokenUsage: null,
    model: null,
  }
  return {
    sessionId: "cogpit-1",
    version: "1",
    gitBranch: "browser-panel",
    cwd: "/repo",
    slug: "",
    name: "",
    model: "",
    turns: [turn],
    stats: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      toolCallCounts: {},
      errorCount: 0,
      totalDurationMs: 0,
      turnCount: 1,
    },
    digest: EMPTY_SESSION_DIGEST,
  }
}

function contextOf(session: SessionView | null = null): WorkspacePanelContext {
  return {
    sessionId: session?.sessionId ?? null,
    sessionChangeKey: 0,
    projectPath: "/repo",
    hasFileChanges: false,
    canAccessHostFiles: true,
    canUseBrowser: true,
  }
}

/** The panel with `session` open, as the workspace shows it. */
function panel(session: SessionView | null = null) {
  return (
    <InSession session={session}>
      <BrowserPanel context={contextOf(session)} active closePanel={closePanel} />
    </InSession>
  )
}

function setup(session: SessionView | null = null) {
  const user = userEvent.setup()
  return { user, ...render(panel(session)) }
}

function selectedName(): string {
  return screen.getByRole("button", { name: "Switch browser" }).textContent ?? ""
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  socketSessions.length = 0
  installed = true
  browsers = [browserOf()]
  socketState = "live"
  socketStatus = "connected"
  socketError = null
  listError = null
  listRead = true
  lastFrameAt = Date.now()
  frame = null
  tabs = []
  page = null
  pageGeneration = 0
  sessionBarRenders = 0
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => {}) },
  })
})

describe("BrowserPanel", () => {
  it("sends the chosen tab id when closing a tab", async () => {
    tabs = [{ targetId: "t2", url: "https://example.test", title: "Example" }]
    const { user } = setup()
    await user.click(screen.getByRole("button", { name: "Close tab: Example" }))
    expect(send).toHaveBeenCalledWith({ type: "close-tab", targetId: "t2" })
    expect(closePanel).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })

  it("offers the install command and the agent skill when the CLI is missing", async () => {
    installed = false
    const { user } = setup()

    expect(screen.getByText("npm i -g agent-browser && agent-browser install")).toBeInTheDocument()
    expect(screen.queryByRole("application", { name: "Browser viewport" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Copy install command" }))
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /install the agent skill/i }))
    expect(await screen.findByRole("heading", { name: "Agent skill" })).toBeInTheDocument()
    // Opening the dialog is not installing: nothing is written until a row is clicked.
    expect(installSkill).not.toHaveBeenCalled()
  })

  it("opens the agent skill dialog from the session bar and installs one CLI", async () => {
    const { user } = setup()

    await user.click(screen.getByRole("button", { name: "Switch browser" }))
    await user.click(await screen.findByRole("button", { name: "Agent skill…" }))

    expect(await screen.findByRole("heading", { name: "Agent skill" })).toBeInTheDocument()
    for (const target of SKILL_TARGETS) {
      expect(screen.getByText(target.label)).toBeInTheDocument()
      expect(screen.getByText(target.configRoot)).toBeInTheDocument()
    }
    // The one already installed offers nothing to click; the other does.
    expect(screen.queryByRole("button", { name: "Install for First CLI" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Install for Second CLI" }))
    expect(installSkill).toHaveBeenCalledWith(AGENT_KINDS[1])
  })

  it("opens a page from the stopped state, prefilled with the last one", async () => {
    socketState = "stopped"
    browsers = [browserOf({ lastUrl: "https://last.example" })]
    const { user } = setup()

    expect(screen.getByText(/isn.t running/)).toBeInTheDocument()
    const field = screen.getByLabelText("Page to open")
    expect(field).toHaveValue("https://last.example")

    await user.clear(field)
    await user.type(field, "example.com")
    await user.click(screen.getByRole("button", { name: "Open" }))

    expect(send).toHaveBeenCalledWith({ type: "launch", url: "example.com" })
  })

  it("says what it is waiting for while connecting", () => {
    socketState = "connecting"
    setup()

    expect(screen.getByRole("status")).toHaveTextContent("Connecting to default")
    expect(screen.queryByRole("application", { name: "Browser viewport" })).not.toBeInTheDocument()
  })

  it("reports the stream in the nav bar, not over the page", () => {
    const { rerender } = setup()

    const viewport = screen.getByRole("application", { name: "Browser viewport" })
    expect(screen.getByLabelText("Page URL")).toBeInTheDocument()
    expect(screen.getByText("LIVE")).toBeInTheDocument()
    // Nothing the panel draws sits on top of the page.
    expect(viewport.parentElement?.textContent).not.toContain("LIVE")

    lastFrameAt = Date.now() - 10_000
    rerender(panel())
    expect(screen.getByText("IDLE")).toBeInTheDocument()
  })

  it("follows the agent to another browser that exists", async () => {
    browsers = [browserOf(), WORK]
    setup(sessionDriving("agent-browser --session work open https://example.com"))

    await waitFor(() => expect(selectedName()).toContain("work"))
    expect(socketSessions).toContain("work")
  })

  it("leaves an unknown browser alone", async () => {
    browsers = [browserOf()]
    setup(sessionDriving("agent-browser --session ghost open https://example.com"))

    await waitFor(() => expect(selectedName()).toContain("default"))
    expect(socketSessions).not.toContain("ghost")
  })

  it("keeps a browser the user just picked, even while following", async () => {
    browsers = [browserOf(), WORK, SHOP]
    const { user, rerender } = setup()

    await user.click(screen.getByRole("button", { name: "Switch browser" }))
    await user.click(await screen.findByRole("button", { name: "Switch to shop" }))
    await waitFor(() => expect(selectedName()).toContain("shop"))

    rerender(panel(sessionDriving("agent-browser --session work open https://example.com")))

    await waitFor(() => expect(selectedName()).toContain("shop"))
    expect(socketSessions).not.toContain("work")
  })

  it("captions the page only while the agent drives the browser on screen", async () => {
    browsers = [browserOf(), WORK]
    const { user, rerender } = setup(
      sessionDriving("agent-browser open https://example.com", false),
    )

    expect(screen.getByText("agent-browser open https://example.com")).toBeInTheDocument()
    expect(screen.getByText("running")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Follow agent" }))
    rerender(panel(sessionDriving("agent-browser --session work snapshot")))

    expect(selectedName()).toContain("default")
    expect(screen.queryByText("agent-browser --session work snapshot")).not.toBeInTheDocument()
  })

  it("says the connection dropped rather than passing a frozen page off as live", () => {
    socketStatus = "disconnected"
    frame = frameOf(1)
    setup()

    expect(screen.getByText("Reconnecting…")).toBeInTheDocument()
    expect(screen.getByText("OFFLINE")).toBeInTheDocument()
    expect(screen.queryByText("LIVE")).not.toBeInTheDocument()
    // The last frame is worth more than a black pane while the socket retries.
    expect(screen.getByRole("application", { name: "Browser viewport" })).toBeInTheDocument()
  })

  it("stays quiet about the socket before the first page arrives", () => {
    socketState = "connecting"
    socketStatus = "connecting"
    setup()

    expect(screen.queryByText("Reconnecting…")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Connecting to default")
  })

  it("reports a browser list it could not read", () => {
    listError = "Could not read the browser list (500)"
    setup()

    expect(screen.getByText("Could not read the browser list (500)")).toBeInTheDocument()
  })

  it("offers a retry instead of connecting forever when the list was never read", async () => {
    listRead = false
    listError = "Could not read the browser list (502)"
    const { user } = setup()

    expect(screen.getByText("Could not load the browsers")).toBeInTheDocument()
    expect(screen.getAllByText("Could not read the browser list (502)")).toHaveLength(1)
    expect(screen.queryByText(/Connecting to/)).not.toBeInTheDocument()
    expect(socketSessions.every((session) => session === null)).toBe(true)

    await user.click(screen.getByRole("button", { name: "Retry" }))

    expect(refreshList).toHaveBeenCalledOnce()
  })

  it("keeps connecting while the first read of the list is still out", () => {
    listRead = false
    setup()

    expect(screen.getByRole("status")).toHaveTextContent("Connecting to default")
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
  })

  it("keeps the session bar out of the frame path", () => {
    const { rerender } = setup()
    const before = sessionBarRenders
    expect(before).toBeGreaterThan(0)

    frame = frameOf(2)
    rerender(panel())
    frame = frameOf(3)
    rerender(panel())

    expect(sessionBarRenders).toBe(before)
  })

  it("reports a socket failure beside the page instead of replacing it", async () => {
    socketError = "Could not attach to the page"
    const { user } = setup()

    expect(screen.getByRole("application", { name: "Browser viewport" })).toBeInTheDocument()
    expect(screen.getByText("Could not attach to the page")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Dismiss" }))

    expect(screen.queryByText("Could not attach to the page")).not.toBeInTheDocument()
    expect(screen.getByRole("application", { name: "Browser viewport" })).toBeInTheDocument()
  })
})

describe("BrowserPanel archiving", () => {
  it("switches to default only after the selected browser is archived successfully", async () => {
    browsers = [browserOf(), browserOf({ name: "work", isDefault: false, running: false })]
    const { user } = setup()
    await user.click(screen.getByRole("button", { name: "Switch browser" }))
    await user.click(screen.getByRole("button", { name: "Switch to work" }))
    await user.click(screen.getByRole("button", { name: "Switch browser" }))
    await user.click(await screen.findByRole("button", { name: "Archive work" }))
    expect(setArchived).toHaveBeenCalledWith("work", true)
    await waitFor(() => expect(selectedName()).toContain("default"))
  })

  it("does not follow stale transcript activity into an archived browser", async () => {
    browsers = [browserOf(), browserOf({ name: "work", isDefault: false, running: false, archived: true })]
    setup(sessionDriving("agent-browser --session work open https://example.com"))
    expect(selectedName()).toContain("default")
  })
})

describe("BrowserPanel for a caller with an account of their own", () => {
  const MINE = browserOf({ name: "user-u_bob", isDefault: false, mine: true, control: "own" })
  const ALICES = browserOf({
    name: "user-u_alice",
    isDefault: false,
    account: "Alice",
    control: "watch",
    driverSessionId: "cogpit-1",
    lastUsedAt: "2026-09-06T10:00:00.000Z",
  })

  it("shows their own browser when what was picked before is not listed", async () => {
    browsers = [MINE]
    setup()

    await waitFor(() => expect(selectedName()).toContain("Your browser"))
    expect(socketSessions).not.toContain("default")
    expect(socketSessions).toContain("user-u_bob")
  })

  it("says where their agents' browsers will appear before any agent has browsed", async () => {
    socketState = "stopped"
    browsers = [{ ...MINE, running: false }]
    const { user } = setup()

    expect(screen.getByText("Your agents’ browsers show up here")).toBeInTheDocument()
    await user.type(screen.getByLabelText("Page to open"), "example.com")
    await user.click(screen.getByRole("button", { name: "Open" }))
    expect(send).toHaveBeenCalledWith({ type: "launch", url: "example.com" })
  })

  it("streams a browser they may only watch without taking input", async () => {
    browsers = [MINE, ALICES]
    tabs = [{ targetId: "t2", url: "https://example.test", title: "Example" }]
    const { user } = setup()

    await user.click(screen.getByRole("button", { name: "Switch browser" }))
    await user.click(await screen.findByRole("button", { name: "Switch to Alice's browser" }))

    await waitFor(() => expect(screen.getByRole("img", { name: "Browser viewport, view only" })).toBeInTheDocument())
    expect(screen.queryByRole("application", { name: "Browser viewport" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reload" })).toBeDisabled()
    expect(screen.getByLabelText("Page URL")).toHaveAttribute("readonly")
    expect(screen.queryByRole("button", { name: "Close tab: Example" })).not.toBeInTheDocument()
    expect(screen.getAllByText("View only").length).toBeGreaterThan(0)
    // Which tab they watch is still theirs to pick.
    await user.click(screen.getByRole("button", { name: "Example" }))
    expect(send).toHaveBeenCalledWith({ type: "follow", targetId: "t2" })
  })

  it("offers no way to open a stopped browser they may only watch", () => {
    socketState = "stopped"
    browsers = [MINE, { ...ALICES, running: false }]
    setup(sessionDriving("agent-browser open https://example.com"))

    expect(screen.getByText(/isn.t running/)).toBeInTheDocument()
    expect(screen.queryByLabelText("Page to open")).not.toBeInTheDocument()
  })

  it("follows an agent that named no browser into the session owner's own", async () => {
    browsers = [MINE, { ...ALICES, control: "drive" }]
    setup(sessionDriving("agent-browser open https://example.com"))

    await waitFor(() => expect(selectedName()).toContain("Alice's browser"))
    expect(socketSessions).toContain("user-u_alice")
  })
})

describe("BrowserPanel annotation", () => {
  const frozen = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }))
  vi.mock("@/components/BrowserPanel/BrowserAnnotator", async (importOriginal) => ({
    ...await importOriginal<typeof import("../BrowserAnnotator")>(),
    freezeFrame: (_bitmap: ImageBitmap, provenance: Record<string, unknown>) => ({ ...provenance, canvas: document.createElement("canvas") }),
    BrowserAnnotator: (props: { frame: Record<string, unknown> }) => { frozen.props = props.frame; return <div>annotating</div> },
  }))

  function annotatingPanel() {
    return render(<BrowserPanel context={contextOf()} active closePanel={closePanel} onAnnotate={() => null} />)
  }

  const pageA = { type: "page" as const, targetId: "target-1", url: "https://a.test/", title: "Page A", canGoBack: false, canGoForward: false }

  it("labels the frozen frame with the page it was drawn for, its tab and its draw time", async () => {
    const user = userEvent.setup()
    tabs = [{ targetId: "target-1", url: "https://a.test/", title: "Page A" }, { targetId: "target-2", url: "https://b.test/", title: "Page B" }]
    page = pageA
    pageGeneration = 3
    frame = frameOf(Date.parse("2026-10-29T12:00:00.000Z"), pageA, 3)
    annotatingPanel()
    await user.click(screen.getByRole("button", { name: "Annotate this frame for the message" }))
    expect(frozen.props).toMatchObject({ url: "https://a.test/", title: "Page A", tab: "Page A", capturedAt: "2026-10-29T12:00:00.000Z", deviceWidth: 1280 })
  })

  it("refuses a frame drawn before the page changed, or for another tab", async () => {
    const user = userEvent.setup()
    frozen.props = null
    tabs = [{ targetId: "target-1", url: "https://a.test/", title: "Page A" }]
    // Same tab, but the page navigated after the frame arrived (it may still have been decoding).
    page = { ...pageA, url: "https://a.test/next", title: "Next" }
    pageGeneration = 4
    frame = frameOf(Date.now(), pageA, 3)
    const { rerender } = annotatingPanel()
    await user.click(screen.getByRole("button", { name: "Annotate this frame for the message" }))
    expect(frozen.props).toBeNull()
    expect(screen.getByText(/still drawing/)).toBeInTheDocument()

    // The frame's tab is not the tab its page report names.
    frame = frameOf(Date.now(), { ...pageA, targetId: "target-2" }, 4)
    rerender(<BrowserPanel context={contextOf()} active closePanel={closePanel} onAnnotate={() => null} />)
    await user.click(screen.getByRole("button", { name: "Annotate this frame for the message" }))
    expect(frozen.props).toBeNull()
  })
})

it("opens the requested profile and unique matching tab from a tool call", async () => {
  const user = userEvent.setup()
  browsers = [browserOf(), SHOP]
  tabs = [{ targetId: "tab", url: "https://shop.test/", title: "Store" }]
  const open = vi.fn()
  const session = sessionDriving("agent-browser --session shop open https://shop.test")
  render(<BrowserTargetProvider sessionId="cogpit-1" open={open}>
    <WatchBrowser call={session.turns[0].toolCalls[0]} />{panel()}
  </BrowserTargetProvider>)
  await user.click(screen.getByRole("button", { name: "Watch · shop" }))
  expect(open).toHaveBeenCalledWith("cogpit.browser")
  expect(socketSessions.at(-1)).toBe("shop")
  expect(send).toHaveBeenCalledWith({ type: "follow", targetId: "tab" })
  await user.click(screen.getByRole("button", { name: "Take over" }))
  expect(send).toHaveBeenCalledWith({ type: "takeover", enabled: true })
})
