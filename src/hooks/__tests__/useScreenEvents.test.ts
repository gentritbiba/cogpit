import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { SCREEN_EVENTS_RETRY_MS, useScreenEvents } from "@/hooks/useScreenEvents"
import type { ScreenHostState } from "../../../shared/screen/types"

class MockEventSource {
  static CONNECTING = 0
  static CLOSED = 2
  static instances: MockEventSource[] = []
  readyState = 0
  closed = false
  onmessage: null | ((event: MessageEvent) => void) = null
  onerror: null | (() => void) = null
  constructor(readonly url: string) {
    MockEventSource.instances.push(this)
  }
  close() {
    this.closed = true
    this.readyState = MockEventSource.CLOSED
  }
  message(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) } as MessageEvent)
  }
}

const STATE: ScreenHostState = {
  mode: "control",
  presence: [{ kind: "agent", label: "QA agent", sessionId: "s1", since: "2026-12-10T10:00:00Z", control: true }],
  agentActivity: { sessionId: "s1", summary: "click 640,400", at: "2026-12-10T10:00:01Z" },
}

function latest(): MockEventSource {
  return MockEventSource.instances[MockEventSource.instances.length - 1]
}

describe("useScreenEvents", () => {
  beforeEach(() => {
    MockEventSource.instances = []
    vi.stubGlobal("EventSource", MockEventSource)
    Object.defineProperty(window, "location", {
      value: { pathname: "/d/dev_x/", host: "example.host", hostname: "localhost", protocol: "http:" },
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("reads the named machine's events, this one's even while another is active", () => {
    renderHook(() => useScreenEvents("local"))
    expect(latest().url).toBe("/api/screen/events")
    renderHook(() => useScreenEvents("dev_x"))
    expect(latest().url).toBe("/hub/dev_x/api/screen/events")
  })

  it("follows state events and ignores anything else", () => {
    const { result } = renderHook(() => useScreenEvents("local"))
    expect(result.current).toBeNull()
    act(() => latest().message({ type: "state", state: STATE }))
    expect(result.current).toEqual(STATE)
    act(() => {
      latest().message("{nope")
      latest().message({ type: "other", state: STATE })
      latest().message({ type: "state", state: { mode: "sideways", presence: [], agentActivity: null } })
    })
    expect(result.current).toEqual(STATE)
  })

  it("stays shut while disabled and closes on unmount", () => {
    const { rerender, unmount } = renderHook(({ enabled }) => useScreenEvents("local", enabled), { initialProps: { enabled: false } })
    expect(MockEventSource.instances).toHaveLength(0)
    rerender({ enabled: true })
    expect(MockEventSource.instances).toHaveLength(1)
    unmount()
    expect(latest().closed).toBe(true)
  })

  it("closes while the page sits in the back/forward cache and opens again when it comes back", () => {
    renderHook(() => useScreenEvents("local"))
    const first = latest()
    act(() => { window.dispatchEvent(new Event("pagehide")) })
    expect(first.closed).toBe(true)
    expect(MockEventSource.instances).toHaveLength(1)
    act(() => { window.dispatchEvent(new Event("pageshow")) })
    expect(MockEventSource.instances).toHaveLength(2)
    expect(latest().closed).toBe(false)
  })

  it("forgets the state when the stream is refused and asks again much later", () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useScreenEvents("local"))
    act(() => latest().message({ type: "state", state: STATE }))
    act(() => {
      latest().readyState = MockEventSource.CLOSED
      latest().onerror?.()
    })
    expect(result.current).toBeNull()
    act(() => vi.advanceTimersByTime(SCREEN_EVENTS_RETRY_MS))
    expect(MockEventSource.instances).toHaveLength(2)
  })

  it("lets the browser retry a stream that is only reconnecting", () => {
    const { result } = renderHook(() => useScreenEvents("local"))
    act(() => latest().message({ type: "state", state: STATE }))
    act(() => latest().onerror?.())
    expect(result.current).toEqual(STATE)
    expect(latest().closed).toBe(false)
  })
})
