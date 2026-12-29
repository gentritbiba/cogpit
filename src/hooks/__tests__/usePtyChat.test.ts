import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

vi.mock("@/lib/auth", () => ({
  authFetch: vi.fn(),
}))

vi.mock("@/lib/conversationState", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/conversationState")>(),
  admitReceipt: vi.fn(() => false),
}))

import { authFetch } from "@/lib/auth"
import { admitReceipt } from "@/lib/conversationState"
import { __resetDeliveriesForTest } from "@/lib/commandDelivery"
import { usePtyChat } from "../usePtyChat"

const mockedAuthFetch = vi.mocked(authFetch)

function reply(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

describe("usePtyChat", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    __resetDeliveriesForTest()
  })

  it("starts with idle status and empty pending queue", () => {
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: null })
    )
    expect(result.current.status).toBe("idle")
    expect(result.current.error).toBeUndefined()
    expect(result.current.pendingMessages).toEqual([])
    expect(result.current.isConnected).toBe(false)
  })

  it("does nothing when sendMessage called with no sessionId and no onCreateSession", async () => {
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: null })
    )

    await act(async () => {
      expect(await result.current.sendMessage("hello")).toBe(false)
    })

    expect(result.current.status).toBe("idle")
    expect(mockedAuthFetch).not.toHaveBeenCalled()
  })

  it("does not send or interrupt a read-only session", async () => {
    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "copilot__L3Byb2plY3Q", fileName: "sess/events.jsonl", watchOffset: 0, loadId: 1 },
        parsedSessionId: "sess",
        readOnly: true,
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
      result.current.interrupt()
    })

    expect(result.current.pendingMessages).toEqual([])
    expect(result.current.status).toBe("idle")
    expect(mockedAuthFetch).not.toHaveBeenCalled()
  })

  it("sends message and transitions through connected->idle on success", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
        ultracode: true,
        contextWindowTokens: 200000,
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(result.current.status).toBe("idle")
    // Message stays in queue until consumed by usePendingPrompts on new turn
    expect(result.current.pendingMessages).toEqual(["hello"])
    expect(mockedAuthFetch).toHaveBeenCalledWith("/api/send-message", expect.objectContaining({
      method: "POST",
    }))
    const body = JSON.parse((mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.ultracode).toBe(true)
    expect(body.contextWindowTokens).toBe(200000)
  })

  it("hands an accepted message to the queue the timeline is watching", async () => {
    const receipt = { id: "command", conversationId: "conversation", sessionId: "sess", bindingRevision: 1, state: "queued", intent: "queue", message: "hello", createdAt: 1, updatedAt: 1, position: 1 }
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true, receipt }, 202)).mockResolvedValueOnce(reply({ success: true, receipt: { ...receipt, id: "unwatched" } }, 202))
    vi.mocked(admitReceipt).mockReturnValueOnce(true).mockReturnValueOnce(false)

    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 } })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })
    expect(admitReceipt).toHaveBeenCalledWith(receipt)
    expect(result.current.pendingMessages).toEqual([])

    await act(async () => {
      await result.current.sendMessage("hello")
    })
    expect(result.current.pendingMessages).toEqual(["hello"])
  })

  it("sets error status on failed response", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ error: "Server error" }, 500))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(result.current.status).toBe("error")
    expect(result.current.error).toBe("Server error")
  })

  it("tells the composer a message the server refused on access was not sent", async () => {
    const refused = reply(
      { error: "Your access to this session does not allow this", code: "SESSION_ACCESS_DENIED" },
      403,
      { "X-Cogpit-Session-Access": "view" },
    )
    mockedAuthFetch.mockResolvedValueOnce(refused).mockResolvedValueOnce(reply({ error: "Server error" }, 500))
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 } }),
    )

    let sent: boolean[] = []
    await act(async () => {
      sent = [await result.current.sendMessage("hello"), await result.current.sendMessage("again")]
    })

    expect(sent).toEqual([false, false])
    expect(result.current.pendingMessages).toEqual([])
  })

  it("retries Codex send-message without a rejected model override", async () => {
    const onModelRejected = vi.fn()
    mockedAuthFetch
      .mockResolvedValueOnce(reply({
        error: "There's an issue with the selected model (gpt-5.4-mini). It may not exist or you may not have access to it. Run --model to pick a different model.",
      }, 500))
      .mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "codex__proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
        model: "gpt-5.4-mini",
        onModelRejected,
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(onModelRejected).toHaveBeenCalledWith("gpt-5.4-mini")

    const firstBody = JSON.parse((mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string)
    const secondBody = JSON.parse((mockedAuthFetch.mock.calls[1][1] as RequestInit).body as string)
    expect(firstBody.model).toBe("gpt-5.4-mini")
    expect(secondBody.model).toBeUndefined()
    expect(result.current.status).toBe("idle")
  })

  it("resolves Copilot's Default selection back to auto", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: {
          dirName: "copilot__L3Byb2plY3Q",
          fileName: "123e4567-e89b-42d3-a456-426614174000/events.jsonl",
          watchOffset: 0, loadId: 1,
        },
        model: "",
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    const body = JSON.parse((mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe("auto")
  })

  it("sends the rollout thread UUID (not the nested file path) for Codex sessions without a parsed id", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: {
          dirName: "codex__proj",
          fileName: "2026/07/21/rollout-2026-07-21T22-59-57-e6ab6cc7-cd47-4056-9c5d-52ff33fdabb3.jsonl",
          watchOffset: 0, loadId: 1,
        },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    const body = JSON.parse((mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.sessionId).toBe("e6ab6cc7-cd47-4056-9c5d-52ff33fdabb3")
  })

  it("sets error status when a send fails", async () => {
    mockedAuthFetch.mockRejectedValueOnce(new Error("Network failure"))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(result.current.status).toBe("error")
    expect(result.current.error).toBe("Network failure")
  })

  it("ignores AbortError without setting error state", async () => {
    const abortError = new Error("Aborted")
    abortError.name = "AbortError"
    mockedAuthFetch.mockRejectedValueOnce(abortError)

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    // Should not set error for abort
    expect(result.current.error).toBeUndefined()
  })

  it("calls onCreateSession when no session exists", async () => {
    const onCreateSession = vi.fn().mockResolvedValue("new-session-id")

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: null,
        onCreateSession,
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(onCreateSession).toHaveBeenCalledWith("hello", undefined)
  })

  it("resets state when onCreateSession returns null", async () => {
    const onCreateSession = vi.fn().mockResolvedValue(null)

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: null,
        onCreateSession,
      })
    )

    await act(async () => {
      expect(await result.current.sendMessage("hello")).toBe(false)
    })

    expect(result.current.status).toBe("idle")
    expect(result.current.pendingMessages).toEqual([])
  })

  it("stopAgent aborts request and resets state", async () => {
    // Make fetch hang indefinitely
    mockedAuthFetch.mockImplementation(
      () => new Promise(() => {})
    )

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    // Start sending (don't await)
    act(() => {
      result.current.sendMessage("hello")
    })

    // Stop the agent
    await act(async () => {
      result.current.stopAgent()
    })

    expect(result.current.status).toBe("idle")
    expect(result.current.pendingMessages).toEqual([])
  })

  it("interrupt calls the non-destructive interrupt endpoint and resets state", async () => {
    // Make send-message hang so we have an active request
    mockedAuthFetch.mockImplementation((url) => {
      if (typeof url === "string" && url.includes("stop-session")) {
        return Promise.resolve({} as Response)
      }
      return new Promise(() => {})
    })

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    // Start sending (don't await since it hangs)
    act(() => {
      result.current.sendMessage("hello")
    })
    expect(result.current.status).toBe("connected")
    expect(result.current.pendingMessages).toEqual(["hello"])

    // Interrupt the agent
    await act(async () => {
      result.current.interrupt()
    })

    expect(result.current.status).toBe("idle")
    expect(result.current.pendingMessages).toEqual([])
    expect(mockedAuthFetch).toHaveBeenCalledWith("/api/interrupt-session", expect.objectContaining({
      method: "POST",
    }))
  })

  it("holds a message while the connection is down, and hands it back when cancelled", async () => {
    mockedAuthFetch.mockRejectedValue(new TypeError("Failed to fetch"))
    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    let delivery!: Promise<boolean>
    await act(async () => { delivery = result.current.sendMessage("hello") })
    expect(result.current.waitingDelivery).not.toBeNull()
    expect(result.current.error).toBeUndefined()
    expect(result.current.pendingMessages).toEqual(["hello"])

    await act(async () => { result.current.waitingDelivery!.cancel() })
    expect(await delivery).toBe(false)
    expect(result.current.waitingDelivery).toBeNull()
    expect(result.current.status).toBe("idle")
    expect(mockedAuthFetch).not.toHaveBeenCalledWith("/api/interrupt-session", expect.anything())
  })

  it("removes the message that failed, not the one sent after it", async () => {
    let refuse!: (response: Response) => void
    mockedAuthFetch.mockImplementationOnce(() => new Promise((resolve) => { refuse = resolve })).mockImplementation(() => new Promise(() => {}))
    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )
    let first!: Promise<boolean>
    act(() => { first = result.current.sendMessage("first") })
    act(() => { void result.current.sendMessage("second") })
    await act(async () => {
      refuse(reply({ error: "nope" }, 500, { "Content-Type": "application/json" }))
      expect(await first).toBe(false)
    })
    expect(result.current.pendingMessages).toEqual(["second"])
  })

  it("interrupt does nothing without sessionId", () => {
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: null })
    )

    act(() => {
      result.current.interrupt()
    })

    expect(mockedAuthFetch).not.toHaveBeenCalled()
  })

  it("consumePending removes messages from queue", () => {
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: null })
    )

    // Queue is already empty, consumePending should be safe to call
    act(() => {
      result.current.consumePending()
    })

    expect(result.current.pendingMessages).toEqual([])
  })

  it("queues multiple messages instead of replacing", async () => {
    // Make all fetches hang so messages stay pending
    mockedAuthFetch.mockImplementation(() => new Promise(() => {}))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    act(() => {
      result.current.sendMessage("first")
    })
    act(() => {
      result.current.sendMessage("second")
    })
    act(() => {
      result.current.sendMessage("third")
    })

    expect(result.current.pendingMessages).toEqual(["first", "second", "third"])
  })

  it("uses parsedSessionId over fileName-based id when available", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "old-id.jsonl", watchOffset: 0, loadId: 1 },
        parsedSessionId: "real-uuid-123",
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    const body = JSON.parse(
      (mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string
    )
    expect(body.sessionId).toBe("real-uuid-123")
  })

  it("sets error on non-Error exception during sendMessage", async () => {
    mockedAuthFetch.mockRejectedValueOnce("string error")

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(result.current.status).toBe("error")
    expect(result.current.error).toBe("Unknown error")
  })

  it("uses default error message when response has no error field", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({}, 500))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(result.current.error).toBe("Request failed (500)")
  })

  it("resets state when session changes (sessionId switches)", async () => {
    const source1 = { dirName: "proj", fileName: "sess1.jsonl", watchOffset: 0, loadId: 1 }
    const source2 = { dirName: "proj", fileName: "sess2.jsonl", watchOffset: 0, loadId: 1 }

    // First session has an error
    mockedAuthFetch.mockResolvedValueOnce(reply({ error: "Server error" }, 500))

    const { result, rerender } = renderHook(
      (props) => usePtyChat({ sessionSource: props.source }),
      { initialProps: { source: source1 as typeof source1 | null } }
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })
    expect(result.current.status).toBe("error")

    // Switch to different session
    rerender({ source: source2 })

    // State should be reset
    expect(result.current.status).toBe("idle")
    expect(result.current.error).toBeUndefined()
    expect(result.current.pendingMessages).toEqual([])
  })

  it("handles error in onCreateSession", async () => {
    const onCreateSession = vi.fn().mockRejectedValue(new Error("Create failed"))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: null,
        onCreateSession,
      })
    )

    await act(async () => {
      expect(await result.current.sendMessage("hello")).toBe(false)
    })

    expect(result.current.status).toBe("error")
    expect(result.current.error).toBe("Create failed")
    expect(result.current.pendingMessages).toEqual([])
  })

  it("calls onPermissionsApplied during sendMessage", async () => {
    const onPermissionsApplied = vi.fn()
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
        onPermissionsApplied,
      })
    )

    await act(async () => {
      await result.current.sendMessage("hello")
    })

    expect(onPermissionsApplied).toHaveBeenCalledTimes(1)
  })

  it("sends a permission mode only when one is given, leaving the session's own otherwise", async () => {
    mockedAuthFetch.mockResolvedValue(reply({ success: true }))
    const sessionSource = { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 }
    const picked = { mode: "plan" as const, allowedTools: [], disallowedTools: [] }

    const { result, rerender } = renderHook(
      ({ permissions }) => usePtyChat({ sessionSource, permissions }),
      { initialProps: { permissions: undefined as typeof picked | undefined } },
    )
    await act(async () => {
      await result.current.sendMessage("hello")
    })
    rerender({ permissions: picked })
    await act(async () => {
      await result.current.sendMessage("again")
    })

    const bodies = mockedAuthFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(bodies[0]).not.toHaveProperty("permissions")
    expect(bodies[1].permissions).toEqual(picked)
  })

  it("names the settings the user picked in settingsChange, and none when nothing was picked", async () => {
    mockedAuthFetch.mockResolvedValue(reply({ success: true }))
    const sessionSource = { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 }

    const { result, rerender } = renderHook(
      ({ settingsChange }) => usePtyChat({ sessionSource, model: "sonnet", effort: "high", settingsChange }),
      { initialProps: { settingsChange: [] as Array<"model" | "effort"> } },
    )
    await act(async () => {
      await result.current.sendMessage("hello")
    })
    rerender({ settingsChange: ["model"] })
    await act(async () => {
      await result.current.sendMessage("again")
    })

    const bodies = mockedAuthFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(bodies[0]).not.toHaveProperty("settingsChange")
    expect(bodies[1]).toMatchObject({ model: "sonnet", effort: "high", settingsChange: ["model"] })
  })

  it("carries fast mode and ultracode turned off only when the user picked them", async () => {
    mockedAuthFetch.mockResolvedValue(reply({ success: true }))
    const sessionSource = { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 }

    const { result, rerender } = renderHook(
      ({ settingsChange }) => usePtyChat({ sessionSource, fastMode: false, ultracode: false, settingsChange }),
      { initialProps: { settingsChange: [] as Array<"fastMode" | "ultracode"> } },
    )
    await act(async () => {
      await result.current.sendMessage("hello")
    })
    rerender({ settingsChange: ["fastMode", "ultracode"] })
    await act(async () => {
      await result.current.sendMessage("again")
    })

    const bodies = mockedAuthFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
    expect(bodies[0]).not.toHaveProperty("fastMode")
    expect(bodies[0]).not.toHaveProperty("ultracode")
    expect(bodies[1]).toMatchObject({ fastMode: false, ultracode: false, settingsChange: ["fastMode", "ultracode"] })
  })

  it("reports a settings change sent only once the send went through", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ error: "Server error" }, 500)).mockResolvedValueOnce(reply({ success: true }))
    const onSettingsChangeSent = vi.fn()

    const { result } = renderHook(() => usePtyChat({
      sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      model: "sonnet",
      settingsChange: ["model"],
      onSettingsChangeSent,
    }))
    await act(async () => {
      await result.current.sendMessage("hello")
    })
    expect(onSettingsChangeSent).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.sendMessage("again")
    })
    expect(onSettingsChangeSent).toHaveBeenCalledOnce()
  })

  it("sends images in the request body", async () => {
    mockedAuthFetch.mockResolvedValueOnce(reply({ success: true }))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    const images = [{ data: "base64data", mediaType: "image/png" }]
    await act(async () => {
      await result.current.sendMessage("describe this", images)
    })

    const body = JSON.parse(
      (mockedAuthFetch.mock.calls[0][1] as RequestInit).body as string
    )
    expect(body.images).toEqual(images)
  })

  it("stopAgent does nothing without sessionId", () => {
    const { result } = renderHook(() =>
      usePtyChat({ sessionSource: null })
    )

    act(() => {
      result.current.stopAgent()
    })

    expect(mockedAuthFetch).not.toHaveBeenCalled()
  })

  it("isConnected reflects connected status", async () => {
    // Make fetch hang
    mockedAuthFetch.mockImplementation(() => new Promise(() => {}))

    const { result } = renderHook(() =>
      usePtyChat({
        sessionSource: { dirName: "proj", fileName: "sess.jsonl", watchOffset: 0, loadId: 1 },
      })
    )

    expect(result.current.isConnected).toBe(false)

    // Start sending (don't await since it hangs)
    act(() => {
      result.current.sendMessage("hello")
    })

    // Now status should be "connected"
    expect(result.current.isConnected).toBe(true)
  })
})


it("forwards the exact pending-send destination callback only for that creation", async () => {
  const created = vi.fn()
  const identity = { sessionId: "created-a", cwd: "/actual-worktree", dirName: "actual-project" }
  const onCreateSession = vi.fn(async (_text, _images, callback) => { callback(identity); return identity.sessionId })
  const { result } = renderHook(() => usePtyChat({ sessionSource: null, onCreateSession }))
  await act(async () => { expect(await result.current.sendMessage("first", undefined, created)).toBe(true) })
  expect(onCreateSession).toHaveBeenCalledWith("first", undefined, created)
  expect(created).toHaveBeenCalledExactlyOnceWith(identity)
})
