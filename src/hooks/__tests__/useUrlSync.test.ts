import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { DevicePaneProvider } from "@/contexts/DevicePaneContext"

vi.mock("@/lib/auth", () => ({
  authFetch: vi.fn(),
}))

import { authFetch } from "@/lib/auth"
import type { LoadedSession, SessionAddress, SessionController } from "@/lib/sessionLoader"
import type { SessionView } from "../../../shared/session/sessionDigest"
import { useUrlSync } from "../useUrlSync"
import type { SessionState } from "../useSessionState"

/** Loads what an open resolved; the controller's own behaviour has its own suite. */
const mockedLoadTail = vi.fn<(address: SessionAddress) => Promise<LoadedSession>>()
const sessions: SessionController = {
  openSession: vi.fn(),
  prefetchSession: vi.fn(),
  reloadCurrent: vi.fn(),
  leave: vi.fn(),
  suspend: vi.fn(),
  resume: vi.fn(),
  showing: vi.fn(() => null),
  navigation: vi.fn(() => 0),
}
const mockedAuthFetch = vi.mocked(authFetch)

function makeState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    session: null,
    sessionSource: null,
    selectedTurnIndex: null,
    sidebarOpen: true,
    mainView: "sessions",
    dashboardProject: null,
    ...overrides,
  } as SessionState
}

function loadedSession(dirName: string, fileName: string) {
  return {
    parsed: { turns: [{ index: 0 }] } as unknown as SessionView,
    source: { dirName, fileName, loadId: 1, watchOffset: 100 },
  }
}

describe("useUrlSync", () => {
  const dispatch = vi.fn()
  const resetTurnCount = vi.fn()
  const scrollToBottomInstant = vi.fn()

  function renderUrlSync(state: SessionState = makeState()) {
    return renderHook(() =>
      useUrlSync({
        state,
        dispatch,
        isMobile: false,
        resetTurnCount,
        scrollToBottomInstant,
        sessions,
      })
    )
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(sessions.openSession).mockImplementation(async (target, { commit }) => {
      const address = typeof target === "function" ? await target(new AbortController().signal) : target
      commit(await mockedLoadTail(address))
      return "opened"
    })
    sessionStorage.clear()
    // Reset URL to root
    window.history.replaceState(null, "", "/")
  })

  it("does not load from URL when at root path", () => {
    renderUrlSync()

    // No session load dispatched for root path
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("reports the session in the address as opening until its load settles", async () => {
    expect(renderUrlSync().result.current.openingFromUrl).toBe(false)

    window.history.replaceState(null, "", "/my-project/session-123")
    let land!: (loaded: LoadedSession) => void
    mockedLoadTail.mockReturnValueOnce(new Promise((resolve) => { land = resolve }))
    const { result } = renderUrlSync()
    expect(result.current.openingFromUrl).toBe(true)
    land(loadedSession("my-project", "session-123.jsonl") as LoadedSession)
    await vi.waitFor(() => expect(result.current.openingFromUrl).toBe(false))
  })

  it("loads session from URL on mount when path has session", async () => {
    window.history.replaceState(null, "", "/my-project/session-123")

    mockedLoadTail.mockResolvedValueOnce(loadedSession("my-project", "session-123.jsonl"))

    renderUrlSync()

    // Wait for async load — tail-loaded via the shared session loader
    await vi.waitFor(() => {
      expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: "my-project", fileName: "session-123.jsonl" })
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "LOAD_SESSION",
          source: expect.objectContaining({ watchOffset: 100 }),
        })
      )
    })
  })

  it("resolves a preview session ID and preserves the preview URL", async () => {
    window.history.replaceState(null, "", "/preview/session-123")
    const pushStateSpy = vi.spyOn(window.history, "pushState")
    mockedAuthFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ dirName: "my-project", fileName: "session-123.jsonl" }),
    } as Response)
    mockedLoadTail.mockResolvedValueOnce(loadedSession("my-project", "session-123.jsonl"))

    renderUrlSync()

    await vi.waitFor(() => {
      expect(mockedAuthFetch).toHaveBeenCalledWith("/api/find-session/session-123", { signal: expect.any(AbortSignal), priority: "high" })
      expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: "my-project", fileName: "session-123.jsonl" })
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "LOAD_SESSION" }))
    })
    expect(window.location.pathname).toBe("/preview/session-123")
    expect(pushStateSpy).not.toHaveBeenCalled()
    pushStateSpy.mockRestore()
  })

  it("surfaces a missing preview session without leaving preview mode", async () => {
    window.history.replaceState(null, "", "/preview/missing-session")
    mockedAuthFetch.mockResolvedValueOnce({ ok: false, status: 404 } as Response)

    const { result } = renderUrlSync()

    await vi.waitFor(() => {
      expect(result.current.previewLoadError).toBe("Session missing-session was not found.")
    })
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "GO_HOME" }))
    expect(window.location.pathname).toBe("/preview/missing-session")
  })

  it("dispatches SET_DASHBOARD_PROJECT for project-only path", async () => {
    window.history.replaceState(null, "", "/my-project")

    renderUrlSync()

    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "SET_DASHBOARD_PROJECT", dirName: "my-project" })
      )
    })
  })

  it("returns removed team paths to the home view", async () => {
    window.history.replaceState(null, "", "/team/my-team")

    renderUrlSync()

    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "GO_HOME" })
      )
    })
    expect(window.location.pathname).toBe("/")
  })

  it("dispatches GO_HOME when session load fails", async () => {
    window.history.replaceState(null, "", "/proj/bad-session")

    mockedLoadTail.mockRejectedValueOnce(new Error("Failed to load session (404)"))

    renderUrlSync()

    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "GO_HOME" })
      )
    })
  })

  it("leaves the screen alone when a later open superseded the URL's", async () => {
    window.history.replaceState(null, "", "/proj/slow-session")
    vi.mocked(sessions.openSession).mockResolvedValueOnce("superseded")

    renderUrlSync()

    await vi.waitFor(() => expect(sessions.openSession).toHaveBeenCalled())
    await Promise.resolve()
    expect(dispatch).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe("/proj/slow-session")
  })

  it("pushes URL state when sessionSource changes", () => {
    const pushStateSpy = vi.spyOn(window.history, "pushState")

    const state = makeState({
      sessionSource: { dirName: "proj-a", fileName: "sess-1.jsonl", watchOffset: 0, loadId: 1 },
    })

    renderUrlSync(state)

    expect(pushStateSpy).toHaveBeenCalledWith(null, "", "/proj-a/sess-1")
    pushStateSpy.mockRestore()
  })

  it("round-trips a nested Codex rollout path through the URL", async () => {
    const dirName = "codex__L3RtcC9wcm9qZWN0"
    const fileName = "2026/07/21/rollout-2026-07-21T22-59-57-e6ab6cc7-cd47-4056-9c5d-52ff33fdabb3.jsonl"
    const stem = fileName.replace(/\.jsonl$/, "")
    const pushStateSpy = vi.spyOn(window.history, "pushState")

    const { unmount } = renderUrlSync(makeState({
      sessionSource: { dirName, fileName, watchOffset: 0, loadId: 1 },
    }))

    expect(pushStateSpy).toHaveBeenCalledWith(
      null,
      "",
      `/${dirName}/${encodeURIComponent(stem)}`,
    )
    unmount()
    pushStateSpy.mockRestore()

    window.history.replaceState(null, "", `/${dirName}/${encodeURIComponent(stem)}`)
    mockedLoadTail.mockResolvedValueOnce(loadedSession(dirName, fileName))
    renderUrlSync()

    await vi.waitFor(() => {
      expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: dirName, fileName: fileName })
    })
  })

  it("uses a canonical UUID URL for Copilot and restores its events file", async () => {
    const dirName = "copilot__L3RtcC9wcm9qZWN0"
    const sessionId = "68596e24-db5d-46a4-86fe-9d82425f36d7"
    const fileName = `${sessionId}/events.jsonl`
    const pushStateSpy = vi.spyOn(window.history, "pushState")

    const { unmount } = renderUrlSync(makeState({
      sessionSource: { dirName, fileName, watchOffset: 0, loadId: 1 },
    }))

    expect(pushStateSpy).toHaveBeenCalledWith(null, "", `/${dirName}/${sessionId}`)
    unmount()
    pushStateSpy.mockRestore()

    window.history.replaceState(null, "", `/${dirName}/${sessionId}`)
    mockedLoadTail.mockResolvedValueOnce(loadedSession(dirName, fileName))
    renderUrlSync()

    await vi.waitFor(() => {
      expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: dirName, fileName: fileName })
    })
  })

  it("pushes project URL for dashboardProject", () => {
    const pushStateSpy = vi.spyOn(window.history, "pushState")

    const state = makeState({
      dashboardProject: "my-project",
    })

    renderUrlSync(state)

    expect(pushStateSpy).toHaveBeenCalledWith(null, "", "/my-project")
    pushStateSpy.mockRestore()
  })

  it("pushes project URL for a pending session before it is finalized", () => {
    const pushStateSpy = vi.spyOn(window.history, "pushState")

    const state = makeState({
      pendingDirName: "pending-project",
    })

    renderUrlSync(state)

    expect(pushStateSpy).toHaveBeenCalledWith(null, "", "/pending-project")
    pushStateSpy.mockRestore()
  })

  it("handles popstate event (browser back/forward)", async () => {
    window.history.replaceState(null, "", "/")

    const { unmount } = renderUrlSync()

    // Removed team routes resolve to home when reached through history.
    window.history.pushState(null, "", "/team/test-team")
    window.dispatchEvent(new PopStateEvent("popstate"))

    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "GO_HOME" })
      )
    })

    unmount()
    // Reset URL for next test
    window.history.replaceState(null, "", "/")
  })

  it("leaves Back onto another machine to DeviceRoot when it runs in a machine's pane", async () => {
    window.history.replaceState(null, "", "/-Users-foo/uuid")
    mockedLoadTail.mockResolvedValueOnce(loadedSession("-Users-foo", "uuid.jsonl"))
    const { unmount } = renderHook(
      () => useUrlSync({ state: makeState(), dispatch, isMobile: false, resetTurnCount, scrollToBottomInstant, sessions }),
      { wrapper: ({ children }: { children: ReactNode }) => createElement(DevicePaneProvider, { value: "local" }, children) },
    )
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "LOAD_SESSION" })))
    dispatch.mockClear()

    window.history.pushState(null, "", "/d/dev_b/")
    window.dispatchEvent(new PopStateEvent("popstate"))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(dispatch).not.toHaveBeenCalled()
    unmount()
    window.history.replaceState(null, "", "/")
  })

  // ── Device-scoped URLs (/d/:deviceId) ────────────────────────────────────
  describe("/d/:deviceId prefix", () => {
    it("parses a deep link /d/<id>/<dirName>/<sessionId> against the remainder", async () => {
      window.history.replaceState(null, "", "/d/dev_x/-Users-foo/uuid")

      mockedLoadTail.mockResolvedValueOnce(loadedSession("-Users-foo", "uuid.jsonl"))

      renderUrlSync()

      // The device segment is stripped; the load targets the remainder only.
      await vi.waitFor(() => {
        expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: "-Users-foo", fileName: "uuid.jsonl" })
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: "LOAD_SESSION" })
        )
      })
    })

    it("treats /d/<id>/ as the device home (no session load)", () => {
      window.history.replaceState(null, "", "/d/dev_x/")

      renderUrlSync()

      expect(dispatch).not.toHaveBeenCalled()
    })

    it("parses a project-only device path /d/<id>/<dirName>", async () => {
      window.history.replaceState(null, "", "/d/dev_x/-Users-foo")

      renderUrlSync()

      await vi.waitFor(() => {
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: "SET_DASHBOARD_PROJECT", dirName: "-Users-foo" })
        )
      })
    })

    it("returns a removed device-scoped team path to home", async () => {
      window.history.replaceState(null, "", "/d/dev_x/team/alpha")

      renderUrlSync()

      await vi.waitFor(() => {
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: "GO_HOME" })
        )
      })
      expect(window.location.pathname).toBe("/d/dev_x/")
    })

    it("emits a /d/<id>-prefixed path and remembers it when a remote device is active", () => {
      window.history.replaceState(null, "", "/d/dev_x/")
      const pushStateSpy = vi.spyOn(window.history, "pushState")

      const state = makeState({
        sessionSource: { dirName: "proj-a", fileName: "sess-1.jsonl", watchOffset: 0, loadId: 1 },
      })

      renderUrlSync(state)

      expect(pushStateSpy).toHaveBeenCalledWith(null, "", "/d/dev_x/proj-a/sess-1")
      expect(sessionStorage.getItem("cogpit-last-path::dev_x")).toBe(
        "/d/dev_x/proj-a/sess-1"
      )
      pushStateSpy.mockRestore()
    })

    it("keeps unprefixed dirName routes local (no device swallowed)", async () => {
      // A claude dirName starts with "-", a codex one with "codex__" — neither
      // collides with the "/d/" prefix, so these stay on the local device.
      window.history.replaceState(null, "", "/-Users-foo/uuid")

      mockedLoadTail.mockResolvedValueOnce(loadedSession("-Users-foo", "uuid.jsonl"))

      renderUrlSync()

      await vi.waitFor(() => {
        expect(mockedLoadTail).toHaveBeenCalledWith({ dirName: "-Users-foo", fileName: "uuid.jsonl" })
      })
    })

    it("restores device context on popstate to a /d/<id> deep link", async () => {
      window.history.replaceState(null, "", "/")

      const { unmount } = renderUrlSync()

      window.history.pushState(null, "", "/d/dev_x/-Users-foo")
      window.dispatchEvent(new PopStateEvent("popstate"))

      await vi.waitFor(() => {
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ type: "SET_DASHBOARD_PROJECT", dirName: "-Users-foo" })
        )
      })

      unmount()
      window.history.replaceState(null, "", "/")
    })
  })
})
