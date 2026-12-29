import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeProviderUpdateInfo } from "@/__tests__/fixtures"
import { defaultPermissions } from "@/lib/permissions"
import { descriptorFor, type AgentKind } from "@/lib/agents"
import type { SessionAction } from "@/hooks/useSessionState"

vi.mock("@/lib/auth", () => ({
  authFetch: vi.fn(),
}))
const mocks = vi.hoisted(() => ({ fetchProviderUpdates: vi.fn(), toastError: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.fetchProviderUpdates,
}))

import { useProjectSessionLaunch } from "@/hooks/useProjectSessionLaunch"
import { _resetAgentAvailabilityForTests, refreshAgentAvailability } from "@/lib/agents/availability"
import { authFetch } from "@/lib/auth"
import { __resetProjectsStoreForTest } from "@/lib/projectsStore"

const encodeCodexDirName = (cwd: string) => descriptorFor("codex").dirName.encode(cwd)
const mockAuthFetch = vi.mocked(authFetch)
const dispatch = vi.fn<(action: SessionAction) => void>()
const onModelRejected = vi.fn<(model: string) => void>()

const baseOptions = {
  permissionsConfig: defaultPermissions(false),
  dispatch,
  sessions: { openSession: vi.fn(), prefetchSession: vi.fn(), reloadCurrent: vi.fn(), leave: vi.fn(), suspend: vi.fn(), resume: vi.fn(), showing: vi.fn(() => null), navigation: vi.fn(() => 0) },
  isMobile: false,
  defaultAgentKind: "claude" as AgentKind,
  pendingDirName: null as string | null,
  pendingCwd: null as string | null,
  listedDefaultAccount: undefined as string | undefined,
  model: "",
  effort: "high",
  fastMode: false,
  ultracode: false,
  mcpConfig: null as string | null,
  onModelRejected,
}

/** The server's answer about its agents, each signed in or out. */
const agents = (signedIn: Partial<Record<AgentKind, boolean>>) =>
  (Object.entries(signedIn) as Array<[AgentKind, boolean]>).map(([provider, value]) => makeProviderUpdateInfo({ provider, signedIn: value }))

async function machine(signedIn: Partial<Record<AgentKind, boolean>>) {
  mocks.fetchProviderUpdates.mockResolvedValue(agents(signedIn))
  await refreshAgentAvailability()
}

function projects(...entries: Array<{ dirName: string; path: string }>) {
  mockAuthFetch.mockImplementation(async () => new Response(JSON.stringify(entries), { status: 200 }))
}

/** The dispatch that shows a new session about to start. */
const pending = (dirName: string, cwd: string, isMobile = false) =>
  ({ type: "INIT_PENDING_SESSION", dirName, cwd, isMobile })

describe("useProjectSessionLaunch", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    __resetProjectsStoreForTest()
    _resetAgentAvailabilityForTests()
    await machine({ claude: true, codex: true })
    projects()
  })

  it("opens a new draft under the selected default and can switch it back to the system login", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude", signedIn: false }), defaultAccountId: "work" }])
    await refreshAgentAvailability()
    const { result, rerender } = renderHook((options) => useProjectSessionLaunch(options), { initialProps: baseOptions })
    await act(async () => result.current.handleStartNewSession("-repo", "/repo"))
    expect(dispatch).toHaveBeenLastCalledWith(pending("instance__work__-repo", "/repo"))
    rerender({ ...baseOptions, pendingDirName: "instance__work__-repo", pendingCwd: "/repo" })
    await act(async () => result.current.pendingAgentKindChange("claude", "default"))
    expect(dispatch).toHaveBeenLastCalledWith(pending("-repo", "/repo"))
  })

  it("sends the first message under an account chosen just before, without looking anything up", async () => {
    mockAuthFetch.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useProjectSessionLaunch({ ...baseOptions, pendingDirName: "-repo", pendingCwd: "/repo" }))
    act(() => {
      void result.current.pendingAgentKindChange("claude", "work")
      void result.current.createAndSend("hello")
    })
    const [url, init] = mockAuthFetch.mock.calls[0]!
    expect(url).toBe("/api/create-and-send")
    expect(JSON.parse(init!.body as string)).toMatchObject({ dirName: "instance__work__-repo", instanceId: "work" })
  })

  it("leaves the account to the server until it has said which is the default", async () => {
    mockAuthFetch.mockReturnValue(new Promise(() => {}))
    const accountSent = async (defaultAccountId?: string) => {
      _resetAgentAvailabilityForTests()
      if (defaultAccountId) mocks.fetchProviderUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude" }), defaultAccountId }])
      else mocks.fetchProviderUpdates.mockRejectedValue(new Error("unavailable"))
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))
      await act(async () => result.current.handleStartNewSession("-repo", "/repo"))
      act(() => { void result.current.createAndSend("hello") })
      return JSON.parse(mockAuthFetch.mock.calls.at(-1)![1]!.body as string).instanceId
    }
    expect(await accountSent()).toBeUndefined()
    expect(await accountSent("default")).toBe("default")
  })

  it("leaves the chosen account behind when the start falls back to another agent", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([
      makeProviderUpdateInfo({ provider: "claude", signedIn: false }),
      { ...makeProviderUpdateInfo({ provider: "codex" }), defaultAccountId: "work" },
    ])
    await refreshAgentAvailability()
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))
    await act(async () => result.current.handleStartNewSession("-repo", "/repo", true, "default"))
    expect(dispatch).toHaveBeenLastCalledWith(pending(`instance__work__${encodeCodexDirName("/repo")}`, "/repo"))
  })

  it("settles on the account list's default when availability could not say", async () => {
    _resetAgentAvailabilityForTests()
    mocks.fetchProviderUpdates.mockRejectedValue(new Error("unavailable"))
    mockAuthFetch.mockReturnValue(new Promise(() => {}))
    const { result, rerender } = renderHook((options) => useProjectSessionLaunch(options), { initialProps: baseOptions })
    await act(async () => result.current.handleStartNewSession("-repo", "/repo"))
    const draft = { ...baseOptions, pendingDirName: "-repo", pendingCwd: "/repo" }
    rerender(draft)
    expect(result.current.pendingAccountUnknown).toBe(true)

    rerender({ ...draft, listedDefaultAccount: "work" })
    expect(result.current.pendingAccountUnknown).toBe(false)
    expect(dispatch).toHaveBeenLastCalledWith(pending("instance__work__-repo", "/repo"))
    act(() => { void result.current.createAndSend("hello") })
    expect(JSON.parse(mockAuthFetch.mock.calls.at(-1)![1]!.body as string).instanceId).toBe("work")
  })

  it("starts a Claude project immediately", async () => {
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

    await act(async () => result.current.handleStartNewSession("-repo", "/repo"))

    expect(mockAuthFetch).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenLastCalledWith(pending("-repo", "/repo"))
  })

  it("normalizes a stale Claude dirName to the supplied cwd", async () => {
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

    await act(async () => result.current.handleStartNewSession(
      "-repo--claude-worktrees-feature",
      "/repo",
    ))

    expect(mockAuthFetch).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenLastCalledWith(pending("-repo", "/repo"))
  })

  it("starts a Codex project in Codex", async () => {
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

    await act(async () => result.current.handleStartNewSession(encodeCodexDirName("/repo"), "/repo"))

    expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
  })

  it("looks the project path up when a sidebar entry only knows the dirName", async () => {
    projects({ dirName: "-repo", path: "/repo" })
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

    await act(async () => result.current.handleStartNewSession("-repo"))

    expect(dispatch).toHaveBeenLastCalledWith(pending("-repo", "/repo"))
  })

  it("uses the configured provider for a newly selected folder", async () => {
    const { result } = renderHook(() => useProjectSessionLaunch({
      ...baseOptions,
      defaultAgentKind: "codex",
      isMobile: true,
    }))

    act(() => result.current.handleStartNewFolder("/new/repo"))

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(pending(encodeCodexDirName("/new/repo"), "/new/repo", true)))
  })

  describe("choosing an agent that is set up", () => {
    it("takes the default agent when the project's own is signed out", async () => {
      await machine({ claude: true, codex: false, copilot: true })
      projects({ dirName: "-old-repo", path: "/repo" })
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      await act(async () => result.current.handleStartNewSession(encodeCodexDirName("/repo"), "/repo"))

      // Claude's directory is the one the server knows, not one encoded afresh.
      expect(dispatch).toHaveBeenLastCalledWith(pending("-old-repo", "/repo"))
    })

    it("takes any other when the default is signed out too", async () => {
      await machine({ claude: false, codex: true })
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      await act(async () => result.current.handleStartNewSession("-repo", "/repo"))

      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
    })

    it("stays with the project's agent when none is set up", async () => {
      await machine({ claude: false, codex: false })
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      await act(async () => result.current.handleStartNewSession(encodeCodexDirName("/repo"), "/repo"))

      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
    })

    it("waits for the server's first answer", async () => {
      _resetAgentAvailabilityForTests()
      let answer!: (value: unknown) => void
      mocks.fetchProviderUpdates.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      const started = result.current.handleStartNewSession("-repo", "/repo")
      await act(async () => {})
      expect(dispatch).not.toHaveBeenCalled()

      answer(agents({ claude: false, codex: true }))
      await act(async () => started)
      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
    })

    it("leaves a folder under an account of its own with that account", async () => {
      await machine({ claude: false, codex: true })
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      await act(async () => result.current.handleStartNewSession("instance__work__-repo", "/repo"))

      expect(dispatch).toHaveBeenLastCalledWith(pending("instance__work__-repo", "/repo"))
    })
  })

  describe("switching the pending session's agent", () => {
    const switching = (pendingDirName: string, pendingCwd: string | null) =>
      renderHook(() => useProjectSessionLaunch({ ...baseOptions, pendingDirName, pendingCwd })).result

    it("keeps the folder, encoding it for the agent", async () => {
      const result = switching("-repo", "/repo")

      await act(async () => result.current.pendingAgentKindChange("codex"))

      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
      expect(mockAuthFetch).not.toHaveBeenCalled()
    })

    it("switches to an agent that is not set up, too", async () => {
      await machine({ claude: true, codex: false })
      const result = switching("-repo", "/repo")

      await act(async () => result.current.pendingAgentKindChange("codex"))

      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
    })

    it("uses the Claude directory the server knows for the folder, looked up once", async () => {
      projects({ dirName: encodeCodexDirName("/repo"), path: "/repo" }, { dirName: "-old-repo", path: "/repo/" })
      const result = switching(encodeCodexDirName("/repo"), "/repo")

      await act(async () => result.current.pendingAgentKindChange("claude"))
      await act(async () => result.current.pendingAgentKindChange("claude"))

      expect(dispatch).toHaveBeenLastCalledWith(pending("-old-repo", "/repo"))
      expect(mockAuthFetch).toHaveBeenCalledOnce()
    })

    it("encodes the folder for Claude when it never ran there", async () => {
      const result = switching(encodeCodexDirName("/new-repo"), "/new-repo")

      await act(async () => result.current.pendingAgentKindChange("claude"))

      expect(dispatch).toHaveBeenLastCalledWith(pending("-new-repo", "/new-repo"))
    })

    it("finds the folder of a pending session that only knows its dirName", async () => {
      projects({ dirName: "-re-po", path: "/re.po" })
      const known = switching("-re-po", null)
      await act(async () => known.current.pendingAgentKindChange("codex"))
      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/re.po"), "/re.po"))

      const decoded = switching(encodeCodexDirName("/elsewhere"), null)
      await act(async () => decoded.current.pendingAgentKindChange("copilot"))
      expect(dispatch).toHaveBeenLastCalledWith(pending(descriptorFor("copilot").dirName.encode("/elsewhere"), "/elsewhere"))
    })

    it("asks for the folder rather than guess it from a name several share", async () => {
      const unlisted = switching("-my-app", null)
      await act(async () => unlisted.current.pendingAgentKindChange("codex"))

      expect(mocks.toastError).toHaveBeenCalledOnce()
      expect(dispatch).not.toHaveBeenCalled()
    })

    it("returns to the account the session was begun in when its provider is switched back", async () => {
      const { result, rerender } = renderHook((props) => useProjectSessionLaunch(props), { initialProps: baseOptions })
      await act(async () => result.current.handleStartNewSession("instance__work__-repo", "/repo"))

      rerender({ ...baseOptions, pendingDirName: "instance__work__-repo", pendingCwd: "/repo" })
      expect(result.current.pendingAccountAgent).toBe("claude")
      await act(async () => result.current.pendingAgentKindChange("codex"))
      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))

      rerender({ ...baseOptions, pendingDirName: encodeCodexDirName("/repo"), pendingCwd: "/repo" })
      await act(async () => result.current.pendingAgentKindChange("claude"))
      expect(dispatch).toHaveBeenLastCalledWith(pending("instance__work__-repo", "/repo"))
    })

    it("drops a switch still being worked out once a message is on its way", async () => {
      let answer = (_response: Response) => {}
      mockAuthFetch.mockReturnValue(new Promise((resolve) => { answer = resolve }))
      const { result } = renderHook(() => useProjectSessionLaunch({ ...baseOptions, pendingDirName: encodeCodexDirName("/repo"), pendingCwd: "/repo" }))

      const switched = result.current.pendingAgentKindChange("claude")
      await act(async () => { await result.current.createAndSend("hello") })
      await act(async () => { answer(new Response("[]", { status: 200 })); await switched })

      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "INIT_PENDING_SESSION" }))
    })

    it("does nothing without a pending session", async () => {
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

      await act(async () => result.current.pendingAgentKindChange("codex"))

      expect(dispatch).not.toHaveBeenCalled()
    })
  })

  it("drops a start the user moved on from while it was worked out", async () => {
    _resetAgentAvailabilityForTests()
    let answer = (_agents: ReturnType<typeof agents>) => {}
    mocks.fetchProviderUpdates.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const navigation = vi.fn(() => 1)
    const { result } = renderHook(() => useProjectSessionLaunch({ ...baseOptions, sessions: { ...baseOptions.sessions, navigation } }))

    const first = result.current.handleStartNewSession("-repo", "/repo")
    navigation.mockReturnValue(2)
    await act(async () => { answer(agents({ claude: true })); await first })

    expect(await first).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("asks again before a message goes out, so one signed out since is not sent to", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))
      vi.setSystemTime(Date.now() + 60_000)
      mocks.fetchProviderUpdates.mockResolvedValue(agents({ claude: false, codex: true }))

      await act(async () => { await result.current.handleStartNewSession("-repo", "/repo", true) })
      expect(dispatch).toHaveBeenLastCalledWith(pending(encodeCodexDirName("/repo"), "/repo"))
    } finally {
      vi.useRealTimers()
    }
  })

  it("starts nothing for a message no agent could take", async () => {
    await machine({ claude: false, codex: false })
    const { result } = renderHook(() => useProjectSessionLaunch(baseOptions))

    expect(await result.current.handleStartNewSession("-repo", "/repo", true)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    await act(async () => result.current.handleStartNewSession("-repo", "/repo"))
    expect(dispatch).toHaveBeenLastCalledWith(pending("-repo", "/repo"))
  })

  it("starts where the server says, unless it names no folder or the user moved on", async () => {
    let folder: string | null = "/srv/company"
    mockAuthFetch.mockImplementation(async () => new Response(JSON.stringify({ path: folder }), { status: 200 }))
    const navigation = vi.fn(() => 1)
    const { result } = renderHook(() => useProjectSessionLaunch({ ...baseOptions, sessions: { ...baseOptions.sessions, navigation } }))

    let outcome: Awaited<ReturnType<typeof result.current.handleStartInStartFolder>> | undefined
    await act(async () => { outcome = await result.current.handleStartInStartFolder() })
    expect(outcome).toBe("started")
    expect(dispatch).toHaveBeenLastCalledWith(pending("-srv-company", "/srv/company"))

    folder = null
    expect(await result.current.handleStartInStartFolder()).toBe("none")

    const late = result.current.handleStartInStartFolder()
    navigation.mockReturnValue(2)
    expect(await late).toBe("moved-on")
  })

  it("keeps launch callbacks and bridge refs stable across runtime-setting changes", () => {
    const { result, rerender } = renderHook(
      (options: typeof baseOptions) => useProjectSessionLaunch(options),
      { initialProps: baseOptions },
    )
    const startSession = result.current.handleStartNewSession
    const finalizedRef = result.current.sessionFinalizedRef
    const refreshRef = result.current.liveSessionsRefreshRef

    rerender({ ...baseOptions, model: "opus", effort: "xhigh" })

    expect(result.current.handleStartNewSession).toBe(startSession)
    expect(result.current.sessionFinalizedRef).toBe(finalizedRef)
    expect(result.current.liveSessionsRefreshRef).toBe(refreshRef)
  })
})
