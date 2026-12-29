import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { STREAM_SILENCE_MS, StreamHeartbeat } from "@/lib/streamHeartbeat"
import { STREAM_HEARTBEAT_EVENT, STREAM_HEARTBEAT_MS } from "../../../shared/contracts/streamHeartbeat"

const stream = () => new EventTarget() as unknown as EventSource
const beat = (source: EventSource) => source.dispatchEvent(new MessageEvent(STREAM_HEARTBEAT_EVENT, { data: "{}" }))

describe("StreamHeartbeat", () => {
  const onSilent = vi.fn()
  let heartbeat: StreamHeartbeat

  beforeEach(() => {
    vi.useFakeTimers()
    onSilent.mockReset()
    heartbeat = new StreamHeartbeat(onSilent)
  })
  afterEach(() => {
    heartbeat.stop()
    vi.useRealTimers()
  })

  it("says nothing while heartbeats arrive, and once when they stop", () => {
    const source = stream()
    heartbeat.follow(source)
    for (let i = 0; i < 10; i++) {
      beat(source)
      vi.advanceTimersByTime(STREAM_HEARTBEAT_MS)
    }
    expect(onSilent).not.toHaveBeenCalled()
    vi.advanceTimersByTime(STREAM_SILENCE_MS * 5)
    expect(onSilent).toHaveBeenCalledTimes(1)
  })

  it("never judges a stream that sends no heartbeats, as an older server's", () => {
    heartbeat.follow(stream())
    vi.advanceTimersByTime(STREAM_SILENCE_MS * 10)
    expect(onSilent).not.toHaveBeenCalled()
  })

  it("stops when told to, and ignores the stream it followed before", () => {
    const before = stream()
    heartbeat.follow(before)
    beat(before)
    heartbeat.follow(stream())
    beat(before)
    vi.advanceTimersByTime(STREAM_SILENCE_MS * 2)
    expect(onSilent).not.toHaveBeenCalled()
  })

  it("waits longer after each silence in a row, until a connection keeps beating", () => {
    const silentAfter = (beats: number) => {
      const source = stream()
      heartbeat.follow(source)
      for (let i = 0; i < beats; i++) beat(source)
      const calls = onSilent.mock.calls.length
      let waited = 0
      while (onSilent.mock.calls.length === calls) {
        vi.advanceTimersByTime(STREAM_HEARTBEAT_MS)
        waited += STREAM_HEARTBEAT_MS
      }
      return waited
    }
    expect(silentAfter(1)).toBe(STREAM_SILENCE_MS)
    expect(silentAfter(1)).toBe(STREAM_SILENCE_MS * 2)
    expect(silentAfter(1)).toBe(STREAM_SILENCE_MS * 4)
    expect(silentAfter(1)).toBe(STREAM_SILENCE_MS * 4)
    expect(silentAfter(2)).toBeLessThanOrEqual(STREAM_SILENCE_MS * 4)
    expect(silentAfter(1)).toBe(STREAM_SILENCE_MS * 2)
  })
})
