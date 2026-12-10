import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MockWebSocket } from "@/__tests__/MockWebSocket"
import { openReconnectingSocket } from "../reconnectingSocket"

function latest(): MockWebSocket {
  return MockWebSocket.latest()
}

function handlers() {
  return { onStatus: vi.fn(), onText: vi.fn(), onBinary: vi.fn() }
}

describe("openReconnectingSocket", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    MockWebSocket.instances = []
    vi.stubGlobal("WebSocket", MockWebSocket)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("opens an arraybuffer socket and splits text from binary", () => {
    const h = handlers()
    openReconnectingSocket("ws://host/__screen", h)
    expect(latest().binaryType).toBe("arraybuffer")
    latest().open()
    latest().onmessage?.({ data: "{}" } as MessageEvent)
    const buffer = new ArrayBuffer(2)
    latest().onmessage?.({ data: buffer } as MessageEvent)
    expect(h.onText).toHaveBeenCalledWith("{}")
    expect(h.onBinary).toHaveBeenCalledWith(buffer, expect.any(Function))
    expect(h.onStatus.mock.calls).toEqual([["connecting", 0], ["connected", 0]])
  })

  it("backs off, counts failures in a row and starts over once open", () => {
    const h = handlers()
    openReconnectingSocket("ws://host/x", h)
    latest().drop()
    expect(h.onStatus).toHaveBeenLastCalledWith("disconnected", 1)
    vi.advanceTimersByTime(500)
    expect(MockWebSocket.instances).toHaveLength(2)
    latest().drop()
    vi.advanceTimersByTime(500)
    expect(MockWebSocket.instances).toHaveLength(2)
    vi.advanceTimersByTime(500)
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(h.onStatus).toHaveBeenLastCalledWith("connecting", 2)
    latest().open()
    expect(h.onStatus).toHaveBeenLastCalledWith("connected", 0)
  })

  it("answers a message only on the connection it came in on", () => {
    const h = handlers()
    openReconnectingSocket("ws://host/x", h)
    latest().open()
    const first = latest()
    first.onmessage?.({ data: new ArrayBuffer(1) } as MessageEvent)
    const reply = h.onBinary.mock.calls[0][1] as (data: string) => boolean
    expect(reply("ack")).toBe(true)
    first.drop()
    vi.advanceTimersByTime(500)
    latest().open()
    expect(reply("late ack")).toBe(false)
    expect(first.sent).toEqual(["ack"])
    expect(latest().sent).toEqual([])
  })

  it("retries at once when asked", () => {
    const socket = openReconnectingSocket("ws://host/x", handlers())
    latest().drop()
    latest().drop()
    socket.retry()
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("sends only while open and stops everything on close", () => {
    const h = handlers()
    const socket = openReconnectingSocket("ws://host/x", h)
    expect(socket.send("early")).toBe(false)
    latest().open()
    expect(socket.send("now")).toBe(true)
    expect(latest().sent).toEqual(["now"])
    socket.close()
    expect(latest().readyState).toBe(MockWebSocket.CLOSED)
    latest().onmessage?.({ data: "late" } as MessageEvent)
    vi.advanceTimersByTime(10_000)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(h.onText).not.toHaveBeenCalled()
  })
})
