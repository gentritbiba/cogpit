import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeProviderUpdateInfo } from "@/__tests__/fixtures"
import type { PendingHumanInput } from "@/contexts/PendingHumanInputContext"
import type { ActiveSessionInfo } from "@/components/LiveSessions/types"

const state = vi.hoisted(() => ({
  sessions: [] as ActiveSessionInfo[], input: {} as PendingHumanInput, canInteract: true,
  processes: [] as Array<{ pid: number; sessionId: string | null }>,
  agents: null as unknown[] | null, recheck: vi.fn(), loading: false,
  fetchProviderUpdates: vi.fn(async () => [] as unknown[]),
  fetchStartFolder: vi.fn(async (): Promise<string | null> => null),
}))
vi.mock("@/lib/folders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/folders")>()),
  fetchStartFolder: state.fetchStartFolder,
}))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: state.fetchProviderUpdates,
}))
vi.mock("@/contexts/SessionInventoryContext", () => ({
  useSessionInventory: () => ({ sessions: state.sessions, procBySession: new Map(), processes: state.processes, loading: state.loading }),
}))
vi.mock("@/hooks/useAgentCheck", () => ({
  useAgentCheck: () => ({ agents: state.agents, checking: false, error: null, recheck: state.recheck }),
}))
const openAgentCheck = vi.fn()
vi.mock("@/components/AgentCheck/AgentCheckHost", () => ({ openAgentCheck: () => openAgentCheck() }))
vi.mock("@/contexts/PendingHumanInputContext", () => ({ usePendingHumanInput: () => state.input }))
const renameSession = vi.fn()
vi.mock("@/hooks/useSessionNames", () => ({ useSessionNames: () => ({ names: {}, rename: renameSession }) }))
vi.mock("@/hooks/useProjectNames", () => ({ useProjectNames: () => ({ names: {} }) }))
vi.mock("@/hooks/useListedPermissions", () => ({ useListedPermissions: () => () => ({ canInteract: state.canInteract }) }))
vi.mock("@/components/ProjectSwitcherList", () => ({
  ProjectSwitcherList: ({ onNewFolder, initialView, selectsOnly }: { onNewFolder: (cwd: string) => void; initialView?: string; selectsOnly?: boolean }) => (
    <button type="button" onClick={() => onNewFolder("/home/me/site")}>Pick from {initialView}{selectsOnly ? ", select only" : ""}</button>
  ),
  useProjectList: () => [],
}))
vi.mock("@/components/ChatInput/ChatInputSettings", () => ({
  ChatInputSettings: ({ agentKind, selectedModel, onAgentKindChange, permissionMode, onPermissionModeChange }: {
    agentKind: string
    selectedModel: string
    onAgentKindChange?: (kind: "codex") => void
    permissionMode?: string
    onPermissionModeChange?: (mode: "acceptEdits") => void
  }) => (
    <>
      <button type="button" onClick={() => onAgentKindChange?.("codex")}>Model {agentKind} {selectedModel || "default"}</button>
      {permissionMode && <button type="button" onClick={() => onPermissionModeChange?.("acceptEdits")}>Access {permissionMode}</button>}
    </>
  ),
}))
import { MissionHome } from "../MissionHome"
import { _resetAgentAvailabilityForTests } from "@/lib/agents/availability"
import { projectDirNameFor } from "@/lib/agents"
import { AppProvider, type AppContextValue } from "@/contexts/AppContext"
import { connection } from "@/components/connections/__tests__/connectionsUi"
import { __resetEditionUiForTest } from "@/edition/registry"
import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import { resetDynamicModelOptions, setDynamicModelOptions } from "@/lib/utils"
import { ALL_CAPABILITIES, NO_CAPABILITIES } from "../../../../shared/contracts/identity"

const row = (sessionId: string, overrides: Partial<ActiveSessionInfo> = {}): ActiveSessionInfo => ({
  sessionId, dirName: "-workspace", fileName: `${sessionId}.jsonl`, projectShortName: "workspace", cwd: "/workspace",
  lastModified: new Date().toISOString(), size: 1, customTitle: sessionId, ...overrides,
})
const start = (sent = true) => ({
  defaultAgentKind: "claude" as const,
  model: { selectedModel: "", onModelChange: vi.fn(), selectedEffort: "", onEffortChange: vi.fn() },
  onStart: vi.fn(async () => sent),
})
const folderButton = (name: string) => screen.getByRole("button", { name: `Folder: ${name}. Change` })
const firstMessage = () => screen.getByRole("textbox", { name: "First message" })
function send(text: string) {
  fireEvent.change(firstMessage(), { target: { value: text } })
  fireEvent.keyDown(firstMessage(), { key: "Enter" })
}
function signIn(capabilities = NO_CAPABILITIES, displayName = "Amanda Lee") {
  setMe({ authenticated: true, edition: "team", user: { id: "u_amanda", username: "amanda", displayName }, capabilities })
}
const permission = (sessionId: string, requestId: string, timestamp = 1) => ({
  sessionId, requestId, timestamp, toolName: "Bash", summary: "bun test",
})

beforeEach(() => {
  localStorage.clear()
  renameSession.mockClear()
  openAgentCheck.mockClear()
  _resetAgentAvailabilityForTests()
  state.fetchProviderUpdates.mockReset().mockResolvedValue([])
  state.fetchStartFolder.mockReset().mockResolvedValue(null)
  state.loading = false
  state.processes = []
  state.agents = null
  state.sessions = [row("lead"), row("lane", { crew: { rootId: "lead", parentId: "lead", startedAt: 1 } })]
  state.canInteract = true
  state.input = {
    permissionsBySession: new Map(), questionsBySession: new Map(), elicitationsBySession: new Map(), dialogsBySession: new Map(),
    awaitingPermission: new Set(), awaitingQuestion: new Set(), awaitingElicitation: new Set(), awaitingDialog: new Set(), awaitingPlan: new Set(),
    responding: new Set(), refresh: vi.fn(), respond: vi.fn().mockResolvedValue(undefined),
    answerQuestion: vi.fn(), answerElicitation: vi.fn(), answerDialog: vi.fn(),
  }
})

afterEach(() => {
  __resetCapabilitiesForTest()
  __resetEditionUiForTest()
  resetDynamicModelOptions()
})

describe("MissionHome", () => {
  it("lists roots once and opens the coordinator, keeping members in its crew", () => {
    const onOpenSession = vi.fn()
    render(<MissionHome onOpenSession={onOpenSession} />)
    const yours = screen.getByRole("region", { name: "Your sessions" })
    expect(within(yours).getAllByRole("listitem")).toHaveLength(1)
    fireEvent.click(within(yours).getByRole("button", { name: /^lead/ }))
    expect(onOpenSession).toHaveBeenCalledWith("-workspace", "lead.jsonl")
    expect(screen.queryByRole("region", { name: "Needs you" })).not.toBeInTheDocument()
    fireEvent.click(within(yours).getByRole("button", { name: "Show crew (1)" }))
    fireEvent.click(within(yours).getByRole("button", { name: "Open lane" }))
    expect(onOpenSession).toHaveBeenLastCalledWith("-workspace", "lane.jsonl")
  })

  it("names the crew members that need the user or are working and lists the rest on demand", () => {
    const member = (id: string, startedAt: number, overrides: Partial<ActiveSessionInfo> = {}) =>
      row(id, { crew: { rootId: "lead", parentId: "lead", startedAt }, ...overrides })
    state.sessions = [
      row("lead"),
      ...Array.from({ length: 200 }, (_, index) => member(`done${index}`, index)),
      member("asker", 300, { lastActivityAt: new Date(Date.now() - 60_000).toISOString() }),
      member("nested", 301, { crew: { rootId: "lead", parentId: "asker", startedAt: 301 } }),
    ]
    state.input.awaitingPermission = new Set(["asker", "nested"])
    render(<MissionHome onOpenSession={vi.fn()} />)
    const crew = screen.getByRole("group", { name: "lead crew" })
    expect(within(crew).getAllByRole("button", { name: /^Open / }).map((chip) => chip.textContent)).toEqual(["nested", "asker"])
    fireEvent.click(within(crew).getByRole("button", { name: "Show crew (202)" }))
    const list = screen.getByRole("list", { name: "lead crew members" })
    expect(within(list).getAllByRole("button")).toHaveLength(202)
    expect(within(list).getAllByRole("button")[0]).toHaveTextContent("nested · via asker")
    expect(within(list).getAllByRole("button")[0]).toHaveTextContent("needs you")
  })

  it("answers the oldest request in place and protects an in-flight keyboard answer", async () => {
    let finish!: () => void
    state.input.respond = vi.fn().mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    state.input.permissionsBySession = new Map([
      ["lane", [permission("lane", "old", 1)]], ["lead", [permission("lead", "new", 2)]],
    ])
    render(<MissionHome onOpenSession={vi.fn()} />)
    const queue = screen.getByRole("region", { name: "Needs you" })
    expect(within(queue).getByText("1 of 2")).toBeInTheDocument()
    fireEvent.keyDown(queue, { key: "Enter" })
    fireEvent.keyDown(queue, { key: "Enter" })
    expect(state.input.respond).toHaveBeenCalledExactlyOnceWith("lane", "old", "allow")
    finish()
  })

  it("moves and opens with the keyboard, without taking shortcuts from an answer field", () => {
    state.input.permissionsBySession = new Map([["lane", [permission("lane", "old")]], ["lead", [permission("lead", "new", 2)]]])
    const onOpenSession = vi.fn()
    render(<MissionHome onOpenSession={onOpenSession} />)
    const queue = screen.getByRole("region", { name: "Needs you" })
    fireEvent.keyDown(queue, { key: "j" })
    expect(within(queue).getByText("2 of 2")).toBeInTheDocument()
    fireEvent.keyDown(queue, { key: "o" })
    expect(onOpenSession).toHaveBeenCalledWith("-workspace", "lead.jsonl")
    const field = document.createElement("textarea")
    queue.append(field)
    fireEvent.keyDown(field, { key: "k" })
    expect(within(queue).getByText("2 of 2")).toBeInTheDocument()
    field.remove()
  })

  it("excludes requests the caller cannot answer, including unlisted sessions", () => {
    state.canInteract = false
    state.input.permissionsBySession = new Map([["unlisted", [permission("unlisted", "p")]]])
    render(<MissionHome onOpenSession={vi.fn()} />)
    expect(screen.queryByRole("region", { name: "Needs you" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument()
  })

  it("defaults Enter to deny when the provider requests it", () => {
    state.input.permissionsBySession = new Map([["lane", [{ ...permission("lane", "p"), defaultToNo: true }]]])
    render(<MissionHome onOpenSession={vi.fn()} />)
    fireEvent.keyDown(screen.getByRole("region", { name: "Needs you" }), { key: "Enter" })
    expect(state.input.respond).toHaveBeenCalledWith("lane", "p", "deny")
  })

  it("starts a session in the latest project with the message typed on the home", async () => {
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    expect(folderButton("workspace")).toHaveAttribute("title", "/workspace")
    expect(screen.getByRole("button", { name: "Model claude default" })).toBeInTheDocument()
    const field = screen.getByRole("textbox", { name: "First message" })
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled()
    fireEvent.change(field, { target: { value: "  fix the login form \n" } })
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true })
    expect(starter.onStart).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: "Enter" })
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-workspace", "/workspace", "fix the login form", undefined, undefined)
    await waitFor(() => expect(field).toHaveValue(""))
  })

  it("says before sending that nothing can take the task", async () => {
    state.fetchProviderUpdates.mockResolvedValue([makeProviderUpdateInfo({ installed: false })])
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    expect(await screen.findByText("No AI is ready here yet.")).toBeInTheDocument()
    fireEvent.change(screen.getByRole("textbox", { name: "First message" }), { target: { value: "hello" } })
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled()
  })

  it("keeps the typed message when the session could not start", async () => {
    const starter = start(false)
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    const field = screen.getByRole("textbox", { name: "First message" })
    fireEvent.change(field, { target: { value: "fix the login form" } })
    fireEvent.keyDown(field, { key: "Enter" })
    await waitFor(() => expect(starter.onStart).toHaveResolved())
    expect(field).toHaveValue("fix the login form")
  })

  it("sends pasted images with the first message, even without text", async () => {
    class Reader {
      onload?: () => void
      result = "data:image/png;base64,eA=="
      readAsDataURL() { queueMicrotask(() => this.onload?.()) }
    }
    class Picture {
      onload?: () => void
      width = 20
      height = 10
      set src(_: string) { queueMicrotask(() => this.onload?.()) }
    }
    vi.stubGlobal("FileReader", Reader)
    vi.stubGlobal("Image", Picture)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,cG5n")
    try {
      const starter = start()
      render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
      const field = screen.getByRole("textbox", { name: "First message" })
      const file = new File(["png"], "shot.png", { type: "image/png" })
      fireEvent.paste(field, { clipboardData: { items: [{ type: "image/png", getAsFile: () => file }] } })
      expect(await screen.findByRole("img", { name: "Upload 1" })).toHaveAttribute("src", "data:image/png;base64,cG5n")
      fireEvent.keyDown(field, { key: "Enter" })
      expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-workspace", "/workspace", "", [{ data: "cG5n", mediaType: "image/png" }], undefined)
      await waitFor(() => expect(screen.queryByRole("img", { name: "Upload 1" })).not.toBeInTheDocument())
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it("starts in the same folder with another agent when the picker switches provider", () => {
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    fireEvent.click(screen.getByRole("button", { name: "Model claude default" }))
    expect(screen.getByRole("button", { name: "Model codex default" })).toBeInTheDocument()
    expect(folderButton("workspace")).toBeInTheDocument()
    send("hello")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith(projectDirNameFor("codex", "/workspace"), "/workspace", "hello", undefined, undefined)
  })

  it("switches provider before any folder is chosen, and starts the chosen folder with it", async () => {
    state.sessions = []
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    fireEvent.click(screen.getByRole("button", { name: "Model claude default" }))
    fireEvent.click(screen.getByRole("button", { name: "Choose a folder" }))
    fireEvent.click(await screen.findByRole("button", { name: "Pick from folders, select only" }))
    send("hello")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith(projectDirNameFor("codex", "/home/me/site"), "/home/me/site", "hello", undefined, undefined)
  })

  it("starts with an agent that is set up when the project's is signed out", async () => {
    state.fetchProviderUpdates.mockResolvedValue([
      makeProviderUpdateInfo({ provider: "claude", signedIn: false }),
      makeProviderUpdateInfo({ provider: "codex" }),
    ])
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    expect(await screen.findByRole("button", { name: "Model codex default" })).toBeInTheDocument()
    send("hello")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith(projectDirNameFor("codex", "/workspace"), "/workspace", "hello", undefined, undefined)
  })

  it("keeps a folder under an account of its own with that account's agent", async () => {
    state.sessions = [row("work", { dirName: "instance__work__-workspace" })]
    state.fetchProviderUpdates.mockResolvedValue([
      makeProviderUpdateInfo({ provider: "claude", signedIn: false }),
      makeProviderUpdateInfo({ provider: "codex" }),
    ])
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    await act(async () => {})
    fireEvent.click(screen.getByRole("button", { name: "Model claude default" }))
    expect(screen.getByRole("button", { name: "Model claude default" })).toBeInTheDocument()
    send("hello")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("instance__work__-workspace", "/workspace", "hello", undefined, undefined)
  })

  it("leaves a model the agent does not offer behind when the provider is switched", () => {
    setDynamicModelOptions("claude", [{ value: "", label: "Default" }, { value: "opus", label: "Opus" }])
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={{ ...starter, model: { ...starter.model, selectedModel: "opus" } }} />)
    fireEvent.click(screen.getByRole("button", { name: "Model claude opus" }))
    expect(screen.getByRole("button", { name: "Model codex default" })).toBeInTheDocument()
  })

  it("keeps the project shown when typing began, even as sessions reorder", () => {
    const starter = start()
    const { rerender } = render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    const field = screen.getByRole("textbox", { name: "First message" })
    fireEvent.change(field, { target: { value: "ship it" } })
    state.sessions = [row("newer", { dirName: "-elsewhere", cwd: "/elsewhere", lastModified: new Date(Date.now() + 60_000).toISOString() }), ...state.sessions]
    rerender(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    expect(folderButton("workspace")).toBeInTheDocument()
    fireEvent.keyDown(field, { key: "Enter" })
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-workspace", "/workspace", "ship it", undefined, undefined)
  })

  it("switches where the session starts from the folder button", async () => {
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    fireEvent.click(folderButton("workspace"))
    fireEvent.click(await screen.findByRole("button", { name: "Pick from projects, select only" }))
    expect(folderButton("site")).toHaveAttribute("title", "/home/me/site")
    send("go")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-home-me-site", "/home/me/site", "go", undefined, undefined)
  })

  it("marks rows whose session or crew is working or waiting", () => {
    state.sessions = [row("lead"), row("lane", { crew: { rootId: "lead", parentId: "lead", startedAt: 1 } }), row("quiet")]
    state.input.permissionsBySession = new Map([["lane", [permission("lane", "p")]]])
    state.input.awaitingPermission = new Set(["lane"])
    render(<MissionHome onOpenSession={vi.fn()} />)
    const yours = screen.getByRole("region", { name: "Your sessions" })
    const leadRow = within(yours).getByRole("button", { name: /^lead/ })
    expect(leadRow.querySelector(".bg-warning")).not.toBeNull()
    expect(within(yours).getByRole("button", { name: /^quiet/ }).querySelector(".bg-warning, .bg-success")).toBeNull()
  })

  it("suggests the checkout a worktree session belongs to", () => {
    state.sessions = [row("wt", { dirName: "-repo--worktrees-feature", cwd: "/repo/.worktrees/feature" })]
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    expect(folderButton("repo")).toBeInTheDocument()
    fireEvent.change(screen.getByRole("textbox", { name: "First message" }), { target: { value: "hi" } })
    fireEvent.keyDown(screen.getByRole("textbox", { name: "First message" }), { key: "Enter" })
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-repo", "/repo", "hi", undefined, undefined)
  })

  it("offers to choose a folder, straight in the folder browser, when nothing suggests one", async () => {
    state.sessions = []
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    await act(async () => {})
    // The model and access chips show before a folder is chosen, too.
    expect(screen.getByRole("button", { name: /^Model claude/ })).toBeInTheDocument()
    expect(firstMessage()).toHaveAttribute("placeholder", "Choose a folder, then describe the task…")
    fireEvent.click(screen.getByRole("button", { name: "Choose a folder" }))
    fireEvent.click(await screen.findByRole("button", { name: "Pick from folders, select only" }))
    expect(folderButton("site")).toBeInTheDocument()
  })

  it("starts someone with nothing recent in the server's folder", async () => {
    state.sessions = []
    state.fetchStartFolder.mockResolvedValue("/home/amanda")
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={starter} />)
    expect(await screen.findByRole("button", { name: "Folder: amanda. Change" })).toBeInTheDocument()
    send("hello")
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-home-amanda", "/home/amanda", "hello", undefined, undefined)
  })

  it("asks for that folder only when nothing is recent, once the list is known", () => {
    const { unmount } = render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    unmount()
    state.sessions = []
    state.loading = true
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    expect(state.fetchStartFolder).not.toHaveBeenCalled()
  })

  it("keeps access chosen here as the next session's draft, per agent, and starts with it", () => {
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={{
      ...starter,
      // Only a read of each agent's default: the home has no way to change the stored access.
      model: { ...starter.model, permissionModeFor: () => "default" as const },
    }} />)

    fireEvent.click(screen.getByRole("button", { name: "Access default" }))
    expect(screen.getByRole("button", { name: "Access acceptEdits" })).toBeInTheDocument()

    // Another agent has its own draft: Claude's choice does not start Codex.
    fireEvent.click(screen.getByRole("button", { name: /^Model claude/ }))
    expect(screen.getByRole("button", { name: "Access default" })).toBeInTheDocument()

    const field = screen.getByRole("textbox", { name: "First message" })
    fireEvent.change(field, { target: { value: "fix the login form" } })
    fireEvent.keyDown(field, { key: "Enter" })
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith(expect.not.stringMatching(/^-workspace$/), "/workspace", "fix the login form", undefined, undefined)
  })

  it("starts the session with the access chosen for its agent", () => {
    const starter = start()
    render(<MissionHome onOpenSession={vi.fn()} start={{
      ...starter,
      model: { ...starter.model, permissionModeFor: () => "default" as const },
    }} />)

    fireEvent.click(screen.getByRole("button", { name: "Access default" }))
    const field = screen.getByRole("textbox", { name: "First message" })
    fireEvent.change(field, { target: { value: "fix the login form" } })
    fireEvent.keyDown(field, { key: "Enter" })
    expect(starter.onStart).toHaveBeenCalledExactlyOnceWith("-workspace", "/workspace", "fix the login form", undefined, "acceptEdits")
  })

  it("asks what to work on and names its shortcuts", () => {
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    expect(screen.getByRole("heading", { level: 1, name: "What would you like to work on?" })).toBeInTheDocument()
    expect(screen.getByText(/for shortcuts ·/)).toHaveTextContent(/^Press \? for shortcuts · (?:⌘|Ctrl\+)K for commands$/)
  })

  it.each([
    ["Amanda Lee", "Hi Amanda, what can I help you with?"],
    ["  ", "What would you like to work on?"],
  ])("greets an account named %j", (displayName, heading) => {
    signIn(NO_CAPABILITIES, displayName)
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    expect(screen.getByRole("heading", { level: 1, name: heading })).toBeInTheDocument()
  })

  it("counts only the agents of sessions listed here as running", () => {
    state.processes = [{ pid: 1, sessionId: "lead" }, { pid: 2, sessionId: "someone-elses" }, { pid: 3, sessionId: null }]
    render(<MissionHome onOpenSession={vi.fn()} />)
    expect(screen.getByText("1 agent running")).toBeInTheDocument()
  })

  describe("on a new install", () => {
    const agent = (displayName: string, signedIn: boolean | "unknown", installed = true) => ({
      kind: "claude", displayName, binary: installed ? { path: "/bin/x", source: "path" } : null,
      unlaunchableChoice: null, version: "1", signedIn, install: { page: "", command: "" }, signIn: null,
    })

    beforeEach(() => {
      state.sessions = []
    })

    it("leads with getting started, ticking each step from real state", async () => {
      state.agents = [agent("Claude Code", true)]
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      const guide = screen.getByRole("region", { name: "Get started" })
      expect(guide).toHaveTextContent("Cogpit lets an AI coding agent work on a project folder on your computer")
      expect(within(guide).getByText("Claude Code is ready.")).toBeInTheDocument()
      expect(within(guide).getAllByLabelText("Done")).toHaveLength(1)
      expect(within(guide).getByRole("link", { name: /first-session guide/ })).toHaveAttribute("href", expect.stringContaining("docs/first-session.md"))

      fireEvent.click(within(guide).getByRole("button", { name: "Check agent setup" }))
      expect(openAgentCheck).toHaveBeenCalledOnce()

      fireEvent.click(within(guide).getByRole("button", { name: "Choose a folder" }))
      fireEvent.click(await screen.findByRole("button", { name: /Pick from folders/ }))
      expect(within(guide).getByText("site")).toBeInTheDocument()
      expect(within(guide).getAllByLabelText("Done")).toHaveLength(2)
      expect(folderButton("site")).toBeInTheDocument()
    })

    it("says what is missing when no agent is ready", () => {
      state.agents = [agent("Claude Code", false)]
      const { unmount } = render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(screen.getByText("Claude Code is installed. Sign in to use it.")).toBeInTheDocument()
      expect(screen.queryByLabelText("Done")).not.toBeInTheDocument()
      unmount()

      state.agents = [agent("Claude Code", false, false)]
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(screen.getByText("No coding agent found on this computer yet.")).toBeInTheDocument()
    })

    it("checks the agents again when the person comes back to the window", () => {
      state.agents = [agent("Claude Code", false)]
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      window.dispatchEvent(new Event("focus"))
      expect(state.recheck).toHaveBeenCalled()
    })

    it("fills the composer with an example first task", () => {
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      const examples = screen.getByRole("group", { name: "Example tasks" })
      fireEvent.click(within(examples).getByRole("button", { name: /^Explain what this project does/ }))
      const field = screen.getByRole("textbox", { name: "First message" })
      expect(field).toHaveValue("Explain what this project does and how its files are organized.")
      expect(field).toHaveFocus()
    })

    it("stays dismissed once dismissed", () => {
      const { unmount } = render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      fireEvent.click(screen.getByRole("button", { name: "Dismiss getting started" }))
      expect(screen.queryByRole("region", { name: "Get started" })).not.toBeInTheDocument()
      expect(screen.queryByRole("group", { name: "Example tasks" })).not.toBeInTheDocument()
      unmount()
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(screen.queryByRole("region", { name: "Get started" })).not.toBeInTheDocument()
    })

    it("goes away once the first session exists", () => {
      state.sessions = [row("first")]
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(screen.queryByRole("region", { name: "Get started" })).not.toBeInTheDocument()
    })
  })

  describe("for an account with no sessions yet", () => {
    beforeEach(() => {
      state.sessions = []
    })
    const examples = () => screen.queryByRole("group", { name: "Example tasks" })
    const guide = () => screen.queryByRole("region", { name: "Get started" })

    it("leaves setting agents up to whoever runs the server", () => {
      signIn()
      const { unmount } = render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(guide()).not.toBeInTheDocument()
      unmount()

      signIn(ALL_CAPABILITIES)
      render(<MissionHome onOpenSession={vi.fn()} start={start()} freshInstall />)
      expect(guide()).toBeInTheDocument()
    })

    it("suggests office work, and fills the composer with it", () => {
      signIn()
      render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
      expect(examples()).toHaveTextContent("What can you help me with?")
      expect(examples()).not.toHaveTextContent("Explain what this project does")
      fireEvent.click(within(examples()!).getByRole("button", { name: "Compare three competitors in a table." }))
      expect(firstMessage()).toHaveValue("Compare three competitors in a table.")
    })

    it("shows no session list, and no examples once there is something to list", () => {
      signIn()
      const { unmount } = render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
      expect(screen.queryByRole("region", { name: "Your sessions" })).not.toBeInTheDocument()
      unmount()

      state.sessions = [row("first")]
      render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
      expect(screen.getByRole("region", { name: "Your sessions" })).toBeInTheDocument()
      expect(examples()).not.toBeInTheDocument()
    })

    it("takes nobody for a newcomer while the list is still being read", () => {
      signIn()
      state.loading = true
      render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
      expect(examples()).not.toBeInTheDocument()
      expect(screen.getByRole("region", { name: "Your sessions" })).toBeInTheDocument()
    })
  })

  it("asks the person to connect their tools, and opens Connections", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/connections"
      ? new Response(JSON.stringify({ connections: [connection("clickup", "ClickUp")], manage: true }), { status: 200 })
      : new Response("Not found", { status: 404 })))
    try {
      const dispatch = vi.fn()
      render(
        <AppProvider value={{ dispatch } as unknown as AppContextValue}>
          <MissionHome onOpenSession={vi.fn()} start={start()} />
        </AppProvider>,
      )
      const card = within(await screen.findByRole("region", { name: "Connect the tools you use" }))
      expect(card.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
      fireEvent.click(card.getByRole("button", { name: "All connections" }))
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "OPEN_EXTENSION_VIEW", id: "connections" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("leaves the shortcuts and the project list out of the simple view", () => {
    const home = <MissionHome onOpenSession={vi.fn()} onBrowseProjects={vi.fn()} start={start()} />
    const { unmount } = render(home)
    expect(screen.getByRole("button", { name: "All projects" })).toBeInTheDocument()
    unmount()

    signIn()
    render(home)
    expect(screen.queryByText(/for shortcuts/)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "All projects" })).not.toBeInTheDocument()
    expect(screen.getByRole("region", { name: "Your sessions" })).toBeInTheDocument()
  })

  it("never shows getting started on an install from before", () => {
    state.sessions = []
    render(<MissionHome onOpenSession={vi.fn()} start={start()} />)
    expect(screen.queryByRole("region", { name: "Get started" })).not.toBeInTheDocument()
    expect(screen.queryByRole("group", { name: "Example tasks" })).not.toBeInTheDocument()
  })

  it("searches every session, including ones too old to list, and clears with Escape", () => {
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString()
    state.sessions = [row("lead"), row("today"), row("recent"), row("ancient", { lastModified: old, lastActivityAt: old, lastUserMessage: "migrate billing" })]
    render(<MissionHome onOpenSession={vi.fn()} />)
    const yours = screen.getByRole("region", { name: "Your sessions" })
    expect(within(yours).queryByRole("button", { name: /^ancient/ })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: "/" })
    const search = screen.getByRole("searchbox", { name: "Search sessions" })
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: "billing" } })
    expect(within(yours).getAllByRole("listitem")).toHaveLength(1)
    expect(within(yours).getByRole("button", { name: /^ancient/ })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: "nothing here" } })
    expect(within(yours).getByText("No session matches “nothing here”.")).toBeInTheDocument()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(search).toHaveValue("")
    expect(within(yours).getAllByRole("listitem")).toHaveLength(3)
  })

  it("renames a session in place, saving with Enter and clearing back to its own title", () => {
    render(<MissionHome onOpenSession={vi.fn()} />)
    const yours = screen.getByRole("region", { name: "Your sessions" })
    fireEvent.click(within(yours).getByRole("button", { name: "Rename lead" }))
    const field = within(yours).getByRole("textbox", { name: "Session name" })
    expect(field).toHaveValue("lead")
    fireEvent.change(field, { target: { value: "  Payload dashboard " } })
    fireEvent.keyDown(field, { key: "Enter" })
    expect(renameSession).toHaveBeenCalledExactlyOnceWith("lead", "Payload dashboard")
    expect(within(yours).queryByRole("textbox", { name: "Session name" })).not.toBeInTheDocument()

    fireEvent.click(within(yours).getByRole("button", { name: "Rename lead" }))
    fireEvent.change(within(yours).getByRole("textbox", { name: "Session name" }), { target: { value: "" } })
    fireEvent.blur(within(yours).getByRole("textbox", { name: "Session name" }))
    expect(renameSession).toHaveBeenLastCalledWith("lead", "")
  })

  it("drops a rename with Escape and never opens the session while editing", () => {
    const onOpenSession = vi.fn()
    render(<MissionHome onOpenSession={onOpenSession} />)
    const yours = screen.getByRole("region", { name: "Your sessions" })
    fireEvent.click(within(yours).getByRole("button", { name: "Rename lead" }))
    const field = within(yours).getByRole("textbox", { name: "Session name" })
    fireEvent.change(field, { target: { value: "nope" } })
    fireEvent.keyDown(field, { key: "Escape" })
    expect(renameSession).not.toHaveBeenCalled()
    expect(onOpenSession).not.toHaveBeenCalled()
    expect(within(yours).getByRole("button", { name: /^lead/ })).toBeInTheDocument()
  })
})
