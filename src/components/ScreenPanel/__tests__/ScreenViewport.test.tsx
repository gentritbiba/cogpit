import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { ScreenViewport } from "@/components/ScreenPanel/ScreenViewport"
import type { ScreenFrame } from "@/hooks/useScreenSocket"
import type { ScreenInputEvent } from "../../../../shared/screen/types"

const CONTAINER = { left: 50, top: 20, width: 800, height: 600 }

class MockResizeObserver {
  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()
}

/** The display is twice the panel, so a mapped point is never accidentally 1:1. */
function frameOf(sourceWidth = 1600, sourceHeight = 1200): ScreenFrame {
  return {
    bitmap: { close: vi.fn() } as unknown as ImageBitmap,
    header: { type: "frame", seq: 1, display: "d1", width: 800, height: 600, sourceWidth, sourceHeight },
    connection: 1,
  }
}

const drawn: Array<[number, number, number, number]> = []

function setup(props: Partial<Parameters<typeof ScreenViewport>[0]> = {}) {
  const input = vi.fn<(events: ScreenInputEvent[]) => void>()
  const view = render(
    <ScreenViewport
      frame={props.frame === undefined ? frameOf() : props.frame}
      control={props.control ?? true}
      paused={props.paused}
      scale={props.scale ?? "fit"}
      input={props.input ?? input}
      onSizeChange={props.onSizeChange ?? vi.fn()}
      onNotice={props.onNotice}
    />,
  )
  return { input, ...view }
}

function canvas(): HTMLCanvasElement {
  return screen.getByRole("application", { name: "Remote screen" }) as HTMLCanvasElement
}

function sent(input: ReturnType<typeof vi.fn>): ScreenInputEvent[] {
  return input.mock.calls.flatMap(([events]) => events as ScreenInputEvent[])
}

describe("ScreenViewport", () => {
  beforeEach(() => {
    drawn.length = 0
    vi.stubGlobal("ResizeObserver", MockResizeObserver)
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ ...CONTAINER, right: 850, bottom: 620, x: 50, y: 20, toJSON: () => ({}) })
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn((_image: unknown, x: number, y: number, width: number, height: number) => {
        drawn.push([x, y, width, height])
      }),
    } as unknown as CanvasRenderingContext2D)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("sends a press as a normalized move then a button down, and the release as up", () => {
    const { input } = setup()
    const capture = vi.spyOn(canvas(), "setPointerCapture")

    fireEvent.pointerDown(canvas(), { clientX: 450, clientY: 320, button: 0, pointerId: 3 })
    fireEvent.pointerUp(canvas(), { clientX: 450, clientY: 320, button: 0, pointerId: 3 })

    expect(canvas()).toHaveFocus()
    expect(capture).toHaveBeenCalledWith(3)
    expect(sent(input)).toEqual([
      { type: "move", x: 0.5, y: 0.5 },
      { type: "button", button: "left", action: "down" },
      { type: "move", x: 0.5, y: 0.5 },
      { type: "button", button: "left", action: "up" },
    ])
  })

  it.each([
    [1, "middle"],
    [2, "right"],
    [3, "back"],
    [4, "forward"],
  ] as const)("maps pointer button %i to %s", (button, name) => {
    const { input } = setup()
    fireEvent.pointerDown(canvas(), { clientX: 50, clientY: 20, button, pointerId: 1 })
    expect(sent(input)).toEqual([{ type: "move", x: 0, y: 0 }, { type: "button", button: name, action: "down" }])
  })

  it("keeps the right button for the screen rather than the browser's menu", () => {
    setup()
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    canvas().dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it("ignores a press outside the picture", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ left: 0, top: 0, width: 800, height: 800, right: 800, bottom: 800, x: 0, y: 0, toJSON: () => ({}) })
    const { input } = setup()
    // 1600×1200 in 800×800 letterboxes 100px above and below.
    fireEvent.pointerDown(canvas(), { clientX: 400, clientY: 50, button: 0, pointerId: 1 })
    expect(input).not.toHaveBeenCalled()
  })

  it("moves the pointer as the mouse moves", () => {
    const { input } = setup()
    fireEvent.pointerMove(canvas(), { clientX: 250, clientY: 170 })
    expect(sent(input)).toEqual([{ type: "move", x: 0.25, y: 0.25 }])
  })

  it("sends keys by their code, and keeps them from the app", () => {
    const { input } = setup()
    const outside = vi.fn()
    window.addEventListener("keydown", outside)

    const down = fireEvent.keyDown(canvas(), { key: "a", code: "KeyA" })
    fireEvent.keyUp(canvas(), { key: "a", code: "KeyA" })

    expect(down).toBe(false)
    expect(outside).not.toHaveBeenCalled()
    expect(sent(input)).toEqual([
      { type: "key", code: "KeyA", action: "down" },
      { type: "key", code: "KeyA", action: "up" },
    ])
    window.removeEventListener("keydown", outside)
  })

  it("types the character of a key that reports no physical key", () => {
    const { input } = setup()
    fireEvent.keyDown(canvas(), { key: "é", code: "" })
    fireEvent.keyUp(canvas(), { key: "é", code: "" })
    fireEvent.keyDown(canvas(), { key: "😀", code: "" })
    fireEvent.keyDown(canvas(), { key: "Unidentified", code: "" })
    expect(sent(input)).toEqual([{ type: "text", text: "é" }, { type: "text", text: "😀" }])
  })

  it("sends plain Escape to the screen and lets Shift+Escape give the keyboard back", () => {
    const { input } = setup()
    canvas().focus()
    fireEvent.keyDown(canvas(), { key: "Escape", code: "Escape" })
    expect(sent(input)).toEqual([{ type: "key", code: "Escape", action: "down" }])
    expect(canvas()).toHaveFocus()

    fireEvent.keyDown(canvas(), { key: "Escape", code: "Escape", shiftKey: true })
    expect(canvas()).not.toHaveFocus()
  })

  it("lets go of every held key and button when focus leaves", () => {
    const { input } = setup()
    fireEvent.pointerDown(canvas(), { clientX: 450, clientY: 320, button: 0, pointerId: 1 })
    fireEvent.keyDown(canvas(), { key: "Alt", code: "AltLeft" })
    input.mockClear()

    fireEvent.blur(canvas())

    expect(sent(input)).toEqual([
      { type: "key", code: "AltLeft", action: "up" },
      { type: "button", button: "left", action: "up" },
    ])
  })

  it("lets go of a held button when the gesture is cancelled or capture is lost", () => {
    const { input } = setup()
    fireEvent.pointerDown(canvas(), { clientX: 450, clientY: 320, button: 2, pointerId: 1 })
    input.mockClear()
    fireEvent.pointerCancel(canvas(), { pointerId: 1, button: -1 })
    expect(sent(input)).toEqual([{ type: "button", button: "right", action: "up" }])

    fireEvent.pointerDown(canvas(), { clientX: 450, clientY: 320, button: 0, pointerId: 2 })
    input.mockClear()
    fireEvent(canvas(), new Event("lostpointercapture", { bubbles: true }))
    expect(sent(input)).toEqual([{ type: "button", button: "left", action: "up" }])
  })

  it("leaves this machine's paste shortcut to the browser and lets go of its modifier over there", () => {
    const { input } = setup()
    fireEvent.keyDown(canvas(), { key: "Control", code: "ControlLeft", ctrlKey: true })
    input.mockClear()
    const paste = fireEvent.keyDown(canvas(), { key: "v", code: "KeyV", ctrlKey: true })
    expect(paste).toBe(true)
    expect(sent(input)).toEqual([{ type: "key", code: "ControlLeft", action: "up" }])
    fireEvent.keyUp(canvas(), { key: "Control", code: "ControlLeft" })
    expect(sent(input)).toHaveLength(1)
  })

  it("holds input back while paused and lets go of what was held", () => {
    const { input, rerender } = setup()
    fireEvent.keyDown(canvas(), { key: "Shift", code: "ShiftLeft" })
    input.mockClear()
    rerender(<ScreenViewport frame={frameOf()} control paused scale="fit" input={input} onSizeChange={vi.fn()} />)
    expect(sent(input)).toEqual([{ type: "key", code: "ShiftLeft", action: "up" }])
    input.mockClear()

    fireEvent.pointerDown(canvas(), { clientX: 450, clientY: 320, button: 0, pointerId: 1 })
    fireEvent.pointerMove(canvas(), { clientX: 250, clientY: 170 })
    fireEvent.keyDown(canvas(), { key: "a", code: "KeyA" })
    fireEvent.wheel(canvas(), { clientX: 450, clientY: 320, deltaY: 300, deltaMode: 0 })
    expect(input).not.toHaveBeenCalled()
  })

  it("adds wheel travel up into whole notches", () => {
    const { input } = setup()
    fireEvent.wheel(canvas(), { clientX: 450, clientY: 320, deltaY: 60, deltaMode: 0 })
    expect(input).not.toHaveBeenCalled()
    fireEvent.wheel(canvas(), { clientX: 450, clientY: 320, deltaY: 60, deltaMode: 0 })
    expect(sent(input)).toEqual([{ type: "move", x: 0.5, y: 0.5 }, { type: "scroll", dx: 0, dy: 1 }])
  })

  it("types a paste as text while it has the keyboard", () => {
    const { input } = setup()
    act(() => canvas().focus())
    const event = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", { value: { getData: () => "héllo ✓" } })
    document.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(sent(input)).toEqual([{ type: "text", text: "héllo ✓" }])
  })

  it("splits a long paste into text events by character, and refuses one too long to type", () => {
    const notice = vi.fn()
    const { input } = setup({ onNotice: notice })
    act(() => canvas().focus())
    const paste = (text: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true })
      Object.defineProperty(event, "clipboardData", { value: { getData: () => text } })
      document.dispatchEvent(event)
    }
    paste("😀".repeat(10_001))
    expect(sent(input)).toEqual([{ type: "text", text: "😀".repeat(10_000) }, { type: "text", text: "😀" }])

    input.mockClear()
    paste("a".repeat(100_001))
    expect(input).not.toHaveBeenCalled()
    expect(notice).toHaveBeenCalledWith("That paste is too long to type: at most 100,000 characters at a time.")
  })

  it("only paints in view mode", () => {
    const { input } = setup({ control: false })
    const image = screen.getByRole("img", { name: "Remote screen, view only" })
    fireEvent.pointerDown(image, { clientX: 450, clientY: 320, button: 0, pointerId: 1 })
    fireEvent.keyDown(image, { key: "a", code: "KeyA" })
    expect(screen.queryByRole("application")).toBeNull()
    expect(input).not.toHaveBeenCalled()
    expect(drawn.at(-1)).toEqual([0, 0, 800, 600])
  })

  it("draws at 1:1 in display pixels and maps against that size", () => {
    const original = window.devicePixelRatio
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true })
    const { input } = setup({ scale: "actual" })

    expect(canvas().style.width).toBe("800px")
    expect(canvas().style.height).toBe("600px")
    expect(drawn.at(-1)).toEqual([0, 0, 800, 600])
    fireEvent.pointerMove(canvas(), { clientX: 250, clientY: 170 })
    expect(sent(input)).toEqual([{ type: "move", x: 0.25, y: 0.25 }])
    Object.defineProperty(window, "devicePixelRatio", { value: original, configurable: true })
  })
})

describe("ScreenViewport agent ping", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ left: 0, top: 0, width: 800, height: 800, right: 800, bottom: 800, x: 0, y: 0, toJSON: () => ({}) })
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function renderWith(ping: { stamp: string; x: number; y: number } | null) {
    return render(
      <ScreenViewport frame={frameOf()} control={false} scale="fit" input={vi.fn()} onSizeChange={vi.fn()} ping={ping} />,
    )
  }

  it("rings the spot on the letterboxed picture, then fades, and rings again for the next input", () => {
    const { rerender } = renderWith({ stamp: "s1:1", x: 0.5, y: 0.25 })
    // 1600×1200 in 800×800: scale 0.5, 100px bands above and below.
    const ping = screen.getByTestId("screen-ping")
    expect(ping.style.left).toBe("400px")
    expect(ping.style.top).toBe("250px")

    act(() => vi.advanceTimersByTime(2_000))
    expect(screen.queryByTestId("screen-ping")).toBeNull()

    rerender(<ScreenViewport frame={frameOf()} control={false} scale="fit" input={vi.fn()} onSizeChange={vi.fn()} ping={{ stamp: "s1:2", x: 0, y: 1 }} />)
    expect(screen.getByTestId("screen-ping").style.top).toBe("700px")
  })

  it("shows nothing without a place", () => {
    renderWith(null)
    expect(screen.queryByTestId("screen-ping")).toBeNull()
  })
})
