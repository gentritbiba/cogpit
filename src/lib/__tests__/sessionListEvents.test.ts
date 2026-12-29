import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn() }))
vi.mock("@/lib/auth", () => ({ authFetch: mocks.authFetch }))

import { REFUSED_RETRY_MS, __resetSessionListEventsForTest, subscribeSessionListEvents } from "@/lib/sessionListEvents"
import { STREAM_SILENCE_MS } from "@/lib/streamHeartbeat"
import { STREAM_HEARTBEAT_EVENT } from "../../../shared/contracts/streamHeartbeat"
import type { SessionListVersionEvent } from "../../../shared/contracts/sessionList"

class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readyState = 1
  closed = false

  constructor(readonly url: string) {
    super()
    FakeEventSource.instances.push(this)
  }

  close(): void {
    this.closed = true
    this.readyState = FakeEventSource.CLOSED
  }

  version(version: number, epoch?: string): void {
    this.dispatchEvent(new MessageEvent("version", { data: JSON.stringify({ version, epoch }) }))
  }

  open(): void {
    this.dispatchEvent(new Event("open"))
  }

  giveUp(): void {
    this.readyState = FakeEventSource.CLOSED
    this.dispatchEvent(new Event("error"))
  }
}

function handlers() {
  return {
    onVersion: vi.fn<(event: SessionListVersionEvent) => void>(),
    onUnsupported: vi.fn<() => void>(),
    onSupported: vi.fn<() => void>(),
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

describe("subscribeSessionListEvents", () => {
  beforeEach(() => {
    FakeEventSource.instances = []
    vi.stubGlobal("EventSource", FakeEventSource)
    mocks.authFetch.mockReset()
  })

  afterEach(() => {
    __resetSessionListEventsForTest()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("reopens a stream whose heartbeats stopped, and hears the version it missed", () => {
    vi.useFakeTimers()
    const subscriber = handlers()
    subscribeSessionListEvents(subscriber)
    const [dead] = FakeEventSource.instances
    dead!.dispatchEvent(new MessageEvent(STREAM_HEARTBEAT_EVENT, { data: "{}" }))
    vi.advanceTimersByTime(STREAM_SILENCE_MS)
    expect(dead!.closed).toBe(true)
    expect(FakeEventSource.instances).toHaveLength(2)
    FakeEventSource.instances[1]!.version(9)
    expect(subscriber.onVersion).toHaveBeenCalledWith({ version: 9 })
    expect(subscriber.onUnsupported).not.toHaveBeenCalled()
  })

  it("shares one stream between subscribers and closes it with the last one", () => {
    const first = handlers()
    const second = handlers()
    const stopFirst = subscribeSessionListEvents(first)
    const stopSecond = subscribeSessionListEvents(second)

    expect(FakeEventSource.instances).toHaveLength(1)
    expect(FakeEventSource.instances[0].url).toBe("/api/session-list/events")
    FakeEventSource.instances[0].version(7, "run-1")
    expect(first.onVersion).toHaveBeenCalledWith({ version: 7, epoch: "run-1" })
    expect(second.onVersion).toHaveBeenCalledWith({ version: 7, epoch: "run-1" })
    FakeEventSource.instances[0].version(8)
    expect(first.onVersion).toHaveBeenLastCalledWith({ version: 8 })

    stopFirst()
    expect(FakeEventSource.instances[0].closed).toBe(false)
    stopSecond()
    expect(FakeEventSource.instances[0].closed).toBe(true)
  })

  it("ignores events that carry no version", () => {
    const listener = handlers()
    subscribeSessionListEvents(listener)
    FakeEventSource.instances[0].dispatchEvent(new MessageEvent("version", { data: "nope" }))
    expect(listener.onVersion).not.toHaveBeenCalled()
  })

  it("reports a server without the stream, also to a later subscriber, and stops asking", async () => {
    mocks.authFetch.mockResolvedValue(new Response("{}", { status: 404 }))
    const first = handlers()
    subscribeSessionListEvents(first)
    FakeEventSource.instances[0].giveUp()
    await flush()

    expect(first.onUnsupported).toHaveBeenCalledOnce()
    const later = handlers()
    subscribeSessionListEvents(later)
    await flush()
    expect(later.onUnsupported).toHaveBeenCalledOnce()
    expect(FakeEventSource.instances).toHaveLength(1)
  })

  it.each([401, 403])("polls while the server refuses the stream with %i, and asks again every 5 min", async (status) => {
    vi.useFakeTimers()
    mocks.authFetch.mockResolvedValue(new Response("{}", { status }))
    const listener = handlers()
    subscribeSessionListEvents(listener)
    FakeEventSource.instances[0].giveUp()
    await vi.advanceTimersByTimeAsync(0)

    expect(listener.onUnsupported).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(REFUSED_RETRY_MS - 1)
    expect(FakeEventSource.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeEventSource.instances).toHaveLength(2)

    // Still refused: no second report, another wait.
    FakeEventSource.instances[1].giveUp()
    await vi.advanceTimersByTimeAsync(0)
    expect(listener.onUnsupported).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(REFUSED_RETRY_MS)
    expect(FakeEventSource.instances).toHaveLength(3)

    FakeEventSource.instances[2].open()
    expect(listener.onSupported).toHaveBeenCalledOnce()
  })

  it("asks a refusing server again at once when a new subscriber comes", async () => {
    vi.useFakeTimers()
    mocks.authFetch.mockResolvedValue(new Response("{}", { status: 403 }))
    const first = handlers()
    subscribeSessionListEvents(first)
    FakeEventSource.instances[0].giveUp()
    await vi.advanceTimersByTimeAsync(0)

    const later = handlers()
    subscribeSessionListEvents(later)
    await vi.advanceTimersByTimeAsync(0)
    expect(later.onUnsupported).toHaveBeenCalledOnce()
    expect(FakeEventSource.instances).toHaveLength(2)
    FakeEventSource.instances[1].open()
    expect(first.onSupported).toHaveBeenCalledOnce()
    expect(later.onSupported).toHaveBeenCalledOnce()
  })

  it("reconnects with a delay after a stream that failed for another reason", async () => {
    vi.useFakeTimers()
    mocks.authFetch.mockResolvedValue(new Response("", { status: 503 }))
    const listener = handlers()
    subscribeSessionListEvents(listener)
    FakeEventSource.instances[0].giveUp()
    await vi.advanceTimersByTimeAsync(0)

    expect(listener.onUnsupported).not.toHaveBeenCalled()
    expect(FakeEventSource.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeEventSource.instances).toHaveLength(2)
  })

  it("opens one stream after a failure, though its heartbeats had gone silent too", async () => {
    vi.useFakeTimers()
    let answer!: (response: Response) => void
    mocks.authFetch.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    subscribeSessionListEvents(handlers())
    FakeEventSource.instances[0].dispatchEvent(new Event(STREAM_HEARTBEAT_EVENT))
    await vi.advanceTimersByTimeAsync(STREAM_SILENCE_MS - 500)
    FakeEventSource.instances[0].giveUp()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeEventSource.instances).toHaveLength(1)
    answer(new Response("", { status: 503 }))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.instances[1].closed).toBe(false)
  })

  it("leaves a dropped connection to the browser's own reconnect", () => {
    subscribeSessionListEvents(handlers())
    const source = FakeEventSource.instances[0]
    source.readyState = 0
    source.dispatchEvent(new Event("error"))
    expect(mocks.authFetch).not.toHaveBeenCalled()
  })

  it("reports no stream where the browser has no EventSource", async () => {
    vi.stubGlobal("EventSource", undefined)
    const listener = handlers()
    subscribeSessionListEvents(listener)
    await flush()
    expect(listener.onUnsupported).toHaveBeenCalledOnce()
  })
})
