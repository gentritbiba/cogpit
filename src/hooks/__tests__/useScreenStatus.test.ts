import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { useScreenStatus } from "@/hooks/useScreenStatus"
import type { ScreenStatus } from "../../../shared/screen/types"

const STATUS: ScreenStatus = {
  platform: "linux",
  backend: "fake",
  available: true,
  displays: [],
  permissions: { capture: "granted", input: "granted" },
  clipboard: false,
  mode: "view",
  presence: [],
  agentActivity: null,
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

describe("useScreenStatus", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    Object.defineProperty(window, "location", {
      value: { pathname: "/", host: "example.host", hostname: "localhost", protocol: "http:" },
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  function urls(): string[] {
    return fetchMock.mock.calls.map(([url]) => String(url))
  }

  it("reads this machine's status without asking its hello", async () => {
    fetchMock.mockResolvedValue(json(200, STATUS))
    const { result } = renderHook(() => useScreenStatus("local", true))
    await waitFor(() => expect(result.current.state).toEqual({ kind: "ready", status: STATUS }))
    expect(urls()).toEqual(["/api/screen/status"])
  })

  it("calls a device too old when its hello has no screenApi", async () => {
    fetchMock.mockResolvedValue(json(200, { app: "cogpit", hubApi: 1 }))
    const { result } = renderHook(() => useScreenStatus("dev_x", true))
    await waitFor(() => expect(result.current.state).toEqual({ kind: "too-old" }))
    expect(urls()).toEqual(["/hub/dev_x/api/hello"])
  })

  it("asks a device with Screen for its status through the hub", async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url.endsWith("/hello") ? json(200, { screenApi: 1 }) : json(200, STATUS),
    ))
    const { result } = renderHook(() => useScreenStatus("dev_x", true))
    await waitFor(() => expect(result.current.state.kind).toBe("ready"))
    expect(urls()).toEqual(["/hub/dev_x/api/hello", "/hub/dev_x/api/screen/status"])
  })

  it.each([
    [404, { error: "Not found" }, { kind: "too-old" }],
    [403, { error: "Forbidden" }, { kind: "forbidden" }],
    [403, { error: "Screen control needs this computer's administrator", code: "FORBIDDEN" }, { kind: "forbidden" }],
    [401, { error: "Sign in" }, { kind: "forbidden" }],
    [503, { error: "Core is down", code: "SCREEN_UNAVAILABLE" }, { kind: "failed", error: "Core is down" }],
  ])("maps a %i to its state", async (status, body, expected) => {
    fetchMock.mockResolvedValue(json(status, body))
    const { result } = renderHook(() => useScreenStatus("local", true))
    await waitFor(() => expect(result.current.state).toEqual(expected))
  })

  it("waits until active, and reads again on refresh", async () => {
    fetchMock.mockResolvedValue(json(200, STATUS))
    const { result, rerender } = renderHook(({ active }) => useScreenStatus("local", active), { initialProps: { active: false } })
    expect(fetchMock).not.toHaveBeenCalled()
    rerender({ active: true })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    act(() => result.current.refresh())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it("reads again only once a read has settled, however slow it is", async () => {
    vi.useFakeTimers()
    const answers: Array<(response: Response) => void> = []
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => answers.push(resolve)))
    const { result } = renderHook(() => useScreenStatus("local", true, 3_000))
    await act(async () => vi.advanceTimersByTime(10_000))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const granted = { ...STATUS, permissions: { capture: "granted", input: "granted" } } as const
    await act(async () => answers[0](json(200, granted)))
    expect(result.current.state).toEqual({ kind: "ready", status: granted })
    await act(async () => vi.advanceTimersByTime(3_000))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it("keeps the status it has through a failed recheck, and keeps checking", async () => {
    vi.useFakeTimers()
    const waiting = { ...STATUS, permissions: { capture: "prompt", input: "prompt" } } as const
    fetchMock
      .mockResolvedValueOnce(json(200, waiting))
      .mockResolvedValueOnce(json(503, { error: "Core is down" }))
      .mockResolvedValueOnce(json(200, STATUS))
    const { result } = renderHook(() => useScreenStatus("local", true, 3_000))
    await act(async () => {})
    expect(result.current.state).toEqual({ kind: "ready", status: waiting })

    await act(async () => vi.advanceTimersByTime(3_000))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.current.state).toEqual({ kind: "ready", status: waiting })

    await act(async () => vi.advanceTimersByTime(3_000))
    expect(result.current.state).toEqual({ kind: "ready", status: STATUS })
    vi.useRealTimers()
  })
})
