import { describe, expect, it } from "vitest"
import {
  pasteEvents,
  actualSizeRect,
  isReleaseShortcut,
  normalizedPoint,
  screenButton,
  SPECIAL_KEYS,
  streamBounds,
  wheelNotches,
} from "../screenInput"
import type { ScreenDisplay } from "../../../../shared/screen/types"

const DISPLAY: ScreenDisplay = { id: "d1", name: "Main", x: 0, y: 0, width: 2560, height: 1440, scale: 2, primary: true }
const KEYS = { key: "Escape", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }

describe("screenInput", () => {
  it("names the five pointer buttons and nothing else", () => {
    expect([0, 1, 2, 3, 4].map(screenButton)).toEqual(["left", "middle", "right", "back", "forward"])
    expect(screenButton(5)).toBeNull()
    expect(screenButton(-1)).toBeNull()
  })

  it("normalizes display pixels and keeps them on the display", () => {
    expect(normalizedPoint({ x: 640, y: 360 }, { width: 1280, height: 720 })).toEqual({ x: 0.5, y: 0.5 })
    expect(normalizedPoint({ x: 2000, y: -5 }, { width: 1280, height: 720 })).toEqual({ x: 1, y: 0 })
    expect(normalizedPoint({ x: 5, y: 5 }, { width: 0, height: 0 })).toEqual({ x: 0, y: 0 })
  })

  it("shows 1:1 at one display pixel per device pixel", () => {
    expect(actualSizeRect({ width: 2560, height: 1440 }, 2)).toEqual({ x: 0, y: 0, width: 1280, height: 720, scale: 0.5 })
    expect(actualSizeRect({ width: 0, height: 1440 }, 2).scale).toBe(0)
  })

  it("adds touchpad deltas up into notches and keeps the rest", () => {
    let remainder = { x: 0, y: 0 }
    const sums: Array<[number, number]> = []
    for (const deltaY of [40, 40, 40, -150]) {
      const step = wheelNotches(remainder, { deltaX: 0, deltaY, deltaMode: 0 })
      remainder = step.remainder
      sums.push([step.dx, step.dy])
    }
    expect(sums).toEqual([[0, 0], [0, 0], [0, 1], [0, -1]])
    expect(remainder.y).toBeCloseTo(-0.3)
  })

  it("counts three lines or one page as a notch", () => {
    expect(wheelNotches({ x: 0, y: 0 }, { deltaX: 3, deltaY: 6, deltaMode: 1 })).toMatchObject({ dx: 1, dy: 2 })
    expect(wheelNotches({ x: 0, y: 0 }, { deltaX: 0, deltaY: 1, deltaMode: 2 })).toMatchObject({ dx: 0, dy: 1 })
  })

  it("releases the keyboard on Shift+Esc only", () => {
    expect(isReleaseShortcut({ ...KEYS, shiftKey: true })).toBe(true)
    expect(isReleaseShortcut(KEYS)).toBe(false)
    expect(isReleaseShortcut({ ...KEYS, shiftKey: true, ctrlKey: true })).toBe(false)
    expect(isReleaseShortcut({ ...KEYS, key: "a", shiftKey: true })).toBe(false)
  })

  it("asks for the panel's backing pixels when fitting and the display's own at 1:1", () => {
    expect(streamBounds("fit", { width: 800, height: 600, dpr: 2 }, DISPLAY)).toEqual({ maxWidth: 1600, maxHeight: 1200 })
    expect(streamBounds("fit", { width: 0, height: 600, dpr: 2 }, DISPLAY)).toBeNull()
    expect(streamBounds("actual", { width: 800, height: 600, dpr: 2 }, DISPLAY)).toEqual({ maxWidth: 2560, maxHeight: 1440 })
    expect(streamBounds("actual", { width: 800, height: 600, dpr: 2 }, null)).toBeNull()
  })

  it("keeps frame bounds within the core's 16 to 8192 pixels", () => {
    expect(streamBounds("fit", { width: 5, height: 6000, dpr: 2 }, DISPLAY)).toEqual({ maxWidth: 16, maxHeight: 8192 })
    expect(streamBounds("actual", { width: 1, height: 1, dpr: 1 }, { ...DISPLAY, width: 10_240, height: 4_320 }))
      .toEqual({ maxWidth: 8192, maxHeight: 4320 })
  })

  it("offers combinations as W3C key codes", () => {
    const codes = SPECIAL_KEYS.flatMap((combo) => combo.keys)
    expect(codes.every((code) => /^[A-Z][A-Za-z0-9]+$/.test(code))).toBe(true)
    expect(SPECIAL_KEYS.find((combo) => combo.label === "Ctrl+Alt+Delete")?.keys).toEqual(["ControlLeft", "AltLeft", "Delete"])
  })

  it("never parts a Windows line ending between two text events", () => {
    const text = "a".repeat(9_999) + "\r\nb\rc"
    const events = pasteEvents(text)!
    expect(events.map((event) => event.type === "text" && event.text)).toEqual(["a".repeat(9_999) + "\n", "b\nc"])
  })
})
