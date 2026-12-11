import type { FitRect } from "@/components/BrowserPanel/pointerMath"
import type { ScreenButton, ScreenDisplay, ScreenInputEvent, ScreenPoint } from "../../../shared/screen/types"

/**
 * Pure mapping from the panel's DOM events to the screen protocol. Points are
 * normalized to the display (0..1), keys travel as `KeyboardEvent.code`, and
 * scrolling as wheel notches, which every platform's injection speaks.
 */

export type ScreenScale = "fit" | "actual"

const BUTTONS: readonly ScreenButton[] = ["left", "middle", "right", "back", "forward"]

/** `PointerEvent.button` to the protocol's name; null for a button it has none for. */
export function screenButton(button: number): ScreenButton | null {
  return BUTTONS[button] ?? null
}

/** A point in display pixels as a fraction of the display. */
export function normalizedPoint(point: { x: number; y: number }, source: { width: number; height: number }): ScreenPoint {
  return {
    x: source.width > 0 ? clamp01(point.x / source.width) : 0,
    y: source.height > 0 ? clamp01(point.y / source.height) : 0,
  }
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1)
}

/**
 * 1:1 — one display pixel per device pixel of this screen — at the top left of
 * a canvas sized to the image, which scrolls inside the panel.
 */
export function actualSizeRect(source: { width: number; height: number }, dpr: number): FitRect {
  if (source.width <= 0 || source.height <= 0 || dpr <= 0) return { x: 0, y: 0, width: 0, height: 0, scale: 0 }
  return { x: 0, y: 0, width: source.width / dpr, height: source.height / dpr, scale: 1 / dpr }
}

const PIXELS_PER_NOTCH = 100
const LINES_PER_NOTCH = 3
const DELTA_LINE = 1
const DELTA_PAGE = 2

/** Scroll travel the panel has seen but not yet sent as whole notches. */
export interface WheelRemainder {
  x: number
  y: number
}

function toNotchUnits(delta: number, mode: number): number {
  if (mode === DELTA_LINE) return delta / LINES_PER_NOTCH
  if (mode === DELTA_PAGE) return delta
  return delta / PIXELS_PER_NOTCH
}

/**
 * Whole notches to send for one wheel event, carrying the fraction over so a
 * touchpad's many small deltas add up rather than round away. Positive is
 * down and right, as in the DOM.
 */
export function wheelNotches(
  remainder: WheelRemainder,
  event: { deltaX: number; deltaY: number; deltaMode: number },
): { dx: number; dy: number; remainder: WheelRemainder } {
  const x = remainder.x + toNotchUnits(event.deltaX, event.deltaMode)
  const y = remainder.y + toNotchUnits(event.deltaY, event.deltaMode)
  const dx = Math.trunc(x)
  const dy = Math.trunc(y)
  return { dx, dy, remainder: { x: x - dx, y: y - dy } }
}

/** Shift+Esc hands the keyboard back to Cogpit; plain Esc goes to the screen. */
export function isReleaseShortcut(event: { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): boolean {
  return event.key === "Escape" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
}

interface ModifierKeys {
  code: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
}

/**
 * This machine's own paste shortcut (Cmd+V on a Mac, Ctrl+V elsewhere). It is
 * left to the browser, whose paste event then types the text on the screen.
 */
export function isLocalPasteShortcut(event: ModifierKeys, mac: boolean): boolean {
  return event.code === "KeyV" && !event.altKey && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
}

export function isMacPlatform(platform = typeof navigator === "undefined" ? "" : navigator.platform): boolean {
  return /Mac|iPhone|iPad/.test(platform)
}

/** Key combinations this machine's browser or OS keeps for itself, sent from a menu instead. */
export interface SpecialKeys {
  label: string
  keys: string[]
}

export const SPECIAL_KEYS: readonly SpecialKeys[] = [
  { label: "Ctrl+Alt+Delete", keys: ["ControlLeft", "AltLeft", "Delete"] },
  { label: "Super / Windows / Command", keys: ["MetaLeft"] },
  { label: "Alt+Tab", keys: ["AltLeft", "Tab"] },
  { label: "Command+Tab", keys: ["MetaLeft", "Tab"] },
  { label: "Command+Space", keys: ["MetaLeft", "Space"] },
  { label: "Alt+F4", keys: ["AltLeft", "F4"] },
  { label: "Ctrl+W", keys: ["ControlLeft", "KeyW"] },
  { label: "Ctrl+T", keys: ["ControlLeft", "KeyT"] },
  { label: "Ctrl+N", keys: ["ControlLeft", "KeyN"] },
  { label: "Print Screen", keys: ["PrintScreen"] },
]

/**
 * The frame size to ask the core for: the panel's backing pixels when fitting
 * (no point sending more than it can show), the display's own size at 1:1.
 */
export function streamBounds(
  scale: ScreenScale,
  panel: { width: number; height: number; dpr: number },
  display: ScreenDisplay | null,
): { maxWidth: number; maxHeight: number } | null {
  if (scale === "actual") return display ? { maxWidth: streamSize(display.width), maxHeight: streamSize(display.height) } : null
  if (panel.width <= 0 || panel.height <= 0) return null
  return { maxWidth: streamSize(panel.width * panel.dpr), maxHeight: streamSize(panel.height * panel.dpr) }
}

/** The core takes frame bounds from 16 to 8192 pixels. */
function streamSize(pixels: number): number {
  return Math.min(Math.max(Math.round(pixels), 16), 8192)
}

/** The core's longest text event, in characters (code points). */
const TEXT_EVENT_CHARS = 10_000
/** A longer paste is refused: typing it would take minutes. */
export const MAX_PASTE_CHARS = 100_000

/** A paste as text events the core accepts, or null when it is too long to type. */
export function pasteEvents(text: string): ScreenInputEvent[] | null {
  // As the core does, before a split could part a CRLF and type two Enters.
  const characters = [...text.replace(/\r\n?/g, "\n")]
  if (characters.length > MAX_PASTE_CHARS) return null
  const events: ScreenInputEvent[] = []
  for (let start = 0; start < characters.length; start += TEXT_EVENT_CHARS) {
    events.push({ type: "text", text: characters.slice(start, start + TEXT_EVENT_CHARS).join("") })
  }
  return events
}
