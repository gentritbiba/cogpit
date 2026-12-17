import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { MockWebSocket } from "@/__tests__/MockWebSocket"
import { useScreenSocket } from "@/hooks/useScreenSocket"
import { encodeFrame } from "../../../shared/frames"
import type { ScreenCoreStatus, ScreenFrameHeader, ScreenHostState, ScreenServerMessage } from "../../../shared/screen/types"

const STATUS: ScreenCoreStatus = {
  platform: "linux",
  backend: "fake",
  available: true,
  displays: [{ id: "fake-0", name: "Fake", x: 0, y: 0, width: 1280, height: 800, scale: 1, primary: true }],
  permissions: { capture: "granted", input: "granted" },
  clipboard: true,
}
const HOST: ScreenHostState = { mode: "control", presence: [], agentActivity: null }

function setLocation(protocol = "http:") {
  Object.defineProperty(window, "location", {
    value: { pathname: "/", host: "example.host:19384", hostname: "localhost", protocol },
    writable: true,
    configurable: true,
  })
}

function frameBuffer(seq: number): ArrayBuffer {
  const header: ScreenFrameHeader = { type: "frame", seq, display: "fake-0", width: 640, height: 400, sourceWidth: 1280, sourceHeight: 800 }
  const bytes = encodeFrame(header, new Uint8Array([1, 2, 3]))
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function emit(message: ScreenServerMessage) {
  MockWebSocket.latest().emit(JSON.stringify(message))
}

describe("useScreenSocket", () => {
  let bitmaps: Array<{ close: ReturnType<typeof vi.fn> }>

  beforeEach(() => {
    MockWebSocket.instances = []
    vi.stubGlobal("WebSocket", MockWebSocket)
    bitmaps = []
    vi.stubGlobal("createImageBitmap", vi.fn(() => {
      const bitmap = { close: vi.fn() }
      bitmaps.push(bitmap)
      return Promise.resolve(bitmap as unknown as ImageBitmap)
    }))
    setLocation()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("stays closed without a machine", () => {
    const { result } = renderHook(() => useScreenSocket(null))
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(result.current.status).toBe("idle")
  })

  it("connects to this machine's /__screen, or to a device's through the hub", () => {
    renderHook(() => useScreenSocket("local"))
    expect(MockWebSocket.latest().url).toBe("ws://example.host:19384/__screen")
    setLocation("https:")
    renderHook(() => useScreenSocket("dev_x"))
    expect(MockWebSocket.latest().url).toBe("wss://example.host:19384/hub/dev_x/__screen")
  })

  it("acknowledges each frame once it is decoded and hands it over", async () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())

    await act(async () => MockWebSocket.latest().emit(frameBuffer(4)))

    expect(MockWebSocket.latest().sent.map((raw) => JSON.parse(raw))).toEqual([{ type: "ack", seq: 4 }])
    expect(result.current.frame?.header.seq).toBe(4)
    expect(result.current.frame?.bitmap).toBe(bitmaps[0])
  })

  it("ignores a malformed frame without acknowledging it", async () => {
    renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())
    await act(async () => MockWebSocket.latest().emit(new Uint8Array([0, 0, 0, 2, 1]).buffer))
    expect(MockWebSocket.latest().sent).toEqual([])
  })

  it("follows hello, displays, state and error messages", () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => {
      MockWebSocket.latest().open()
      emit({ type: "hello", status: STATUS })
      emit({ type: "state", state: HOST })
    })
    expect(result.current.hello).toEqual(STATUS)
    expect(result.current.displays).toEqual(STATUS.displays)
    expect(result.current.hostState).toEqual(HOST)

    const second = { ...STATUS.displays[0], id: "fake-1", primary: false }
    act(() => {
      emit({ type: "displays", displays: [...STATUS.displays, second] })
      emit({ type: "error", code: "SCREEN_LOCKED", message: "The screen is locked" })
    })
    expect(result.current.displays.map((display) => display.id)).toEqual(["fake-0", "fake-1"])
    expect(result.current.error).toEqual({ code: "SCREEN_LOCKED", message: "The screen is locked", display: null })

    act(() => emit({ type: "hello", status: STATUS }))
    expect(result.current.error).toBeNull()
  })

  it("stays closed after the person at that computer stops the capture, until asked to retry", () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => {
      MockWebSocket.latest().open()
      emit({ type: "error", code: "SCREEN_STOPPED", message: "Sharing was stopped on this computer" })
    })
    const stopped = MockWebSocket.latest()
    expect(result.current.status).toBe("stopped")
    expect(result.current.error?.code).toBe("SCREEN_STOPPED")
    expect(stopped.readyState).toBe(MockWebSocket.CLOSED)

    act(() => {
      stopped.drop()
      vi.advanceTimersByTime(30_000)
    })
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(result.current.status).toBe("stopped")

    act(() => result.current.retry())
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(result.current.status).toBe("connecting")
    vi.useRealTimers()
  })

  it("names the display each connection was last configured to show on its errors", () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    const asleep = { type: "error", code: "SCREEN_DISPLAY_ASLEEP", message: "asleep" } as const
    act(() => {
      MockWebSocket.latest().open()
      emit(asleep)
    })
    expect(result.current.error).toEqual({ code: "SCREEN_DISPLAY_ASLEEP", message: "asleep", display: null })
    act(() => {
      result.current.send({ type: "configure", display: "fake-1" })
      result.current.send({ type: "configure", maxWidth: 640 })
      emit(asleep)
    })
    expect(result.current.error?.display).toBe("fake-1")

    act(() => {
      MockWebSocket.latest().drop()
      result.current.retry()
      MockWebSocket.latest().open()
      emit(asleep)
    })
    expect(result.current.error?.display).toBeNull()
  })

  it("opens a fresh socket on reconnect, even while connected, and forgets the asleep error", () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => {
      MockWebSocket.latest().open()
      emit({ type: "hello", status: STATUS })
      emit({ type: "error", code: "SCREEN_DISPLAY_ASLEEP", message: "The display fake-0 is switched off to save power" })
    })
    const first = MockWebSocket.latest()
    expect(result.current.error?.code).toBe("SCREEN_DISPLAY_ASLEEP")

    act(() => result.current.retry())
    expect(MockWebSocket.instances).toHaveLength(1)
    act(() => result.current.reconnect())
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(first.readyState).toBe(MockWebSocket.CLOSED)
    expect(result.current.error).toBeNull()
    expect(result.current.hello).toBeNull()
  })

  it("takes a frame after an error as recovery", async () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => {
      MockWebSocket.latest().open()
      emit({ type: "error", code: "SCREEN_UNAVAILABLE", message: "Capture failed" })
    })
    expect(result.current.error?.code).toBe("SCREEN_UNAVAILABLE")
    await act(async () => MockWebSocket.latest().emit(frameBuffer(2)))
    expect(result.current.error).toBeNull()
  })

  it("keeps an error that came after a frame still decoding", async () => {
    let resolve: (bitmap: ImageBitmap) => void = () => {}
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise<ImageBitmap>((done) => { resolve = done })))
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => {
      MockWebSocket.latest().open()
      MockWebSocket.latest().emit(frameBuffer(1))
      emit({ type: "error", code: "SCREEN_DISPLAY_NOT_FOUND", message: "No such display" })
    })
    await act(async () => resolve({ close: vi.fn() } as unknown as ImageBitmap))
    expect(result.current.frame?.header.seq).toBe(1)
    expect(result.current.error?.code).toBe("SCREEN_DISPLAY_NOT_FOUND")
  })

  it("sends input as one batch and skips an empty one", () => {
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())
    result.current.input([])
    result.current.input([{ type: "move", x: 0.5, y: 0.5 }, { type: "button", button: "left", action: "down" }])
    result.current.send({ type: "configure", maxWidth: 800 })
    expect(MockWebSocket.latest().sent.map((raw) => JSON.parse(raw))).toEqual([
      { type: "input", events: [{ type: "move", x: 0.5, y: 0.5 }, { type: "button", button: "left", action: "down" }] },
      { type: "configure", maxWidth: 800 },
    ])
  })

  it("never acknowledges or shows a frame from a connection that has since dropped", async () => {
    vi.useFakeTimers()
    let resolve: (bitmap: ImageBitmap) => void = () => {}
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise<ImageBitmap>((done) => { resolve = done })))
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())
    const first = MockWebSocket.latest()
    act(() => first.emit(frameBuffer(9)))
    act(() => first.drop())
    act(() => { vi.advanceTimersByTime(500) })
    act(() => MockWebSocket.latest().open())
    expect(result.current.connection).toBe(2)

    const late = { close: vi.fn() }
    await act(async () => resolve(late as unknown as ImageBitmap))

    expect(MockWebSocket.latest()).not.toBe(first)
    expect(MockWebSocket.latest().sent).toEqual([])
    expect(result.current.frame).toBeNull()
    expect(late.close).toHaveBeenCalled()
    vi.useRealTimers()
  })

  it("keeps the picture it already showed through a reconnect", async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())
    await act(async () => MockWebSocket.latest().emit(frameBuffer(1)))
    act(() => MockWebSocket.latest().drop())
    expect(result.current.frame?.header.seq).toBe(1)
    vi.useRealTimers()
  })

  it("counts lost connections and frees the frame on the way out", async () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useScreenSocket("local"))
    act(() => MockWebSocket.latest().open())
    await act(async () => MockWebSocket.latest().emit(frameBuffer(1)))
    act(() => MockWebSocket.latest().drop())
    expect(result.current.status).toBe("disconnected")
    expect(result.current.failures).toBe(1)

    unmount()
    expect(bitmaps[0].close).toHaveBeenCalled()
    vi.useRealTimers()
  })
})
