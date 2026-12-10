import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { cn } from "@/lib/utils"
import { useFocusedPaste } from "@/hooks/useFocusedPaste"
import { useMeasuredSize, usePaintedFrame } from "@/hooks/useFrameCanvas"
import type { ScreenFrame } from "@/hooks/useScreenSocket"
import { fitRect, toDevicePoint, type FitRect } from "@/components/BrowserPanel/pointerMath"
import type { ScreenButton, ScreenInputEvent } from "../../../shared/screen/types"
import {
  actualSizeRect,
  isReleaseShortcut,
  normalizedPoint,
  screenButton,
  wheelNotches,
  type ScreenScale,
  type WheelRemainder,
} from "./screenInput"

/**
 * The live screen. In control it turns pointer, wheel and keys into screen
 * input; in view it only paints. Everything held down — keys and buttons — is
 * let go when focus leaves, so nothing stays pressed on the other machine.
 */

interface ScreenViewportProps {
  frame: ScreenFrame | null
  control: boolean
  scale: ScreenScale
  input: (events: ScreenInputEvent[]) => void
  /** The panel area's CSS size and pixel ratio, once it settles. */
  onSizeChange: (width: number, height: number, dpr: number) => void
  /** Drawn over the visible part of the screen. */
  children?: ReactNode
  className?: string
}

const KEYBOARD_HINT = "Keyboard goes to the screen · Shift+Esc to release"

export function ScreenViewport({ frame, control, scale, input, onSizeChange, children, className }: ScreenViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pendingMove = useRef<{ clientX: number; clientY: number } | null>(null)
  const moveFrame = useRef<number | null>(null)
  const dragging = useRef(false)
  const wheel = useRef<WheelRemainder>({ x: 0, y: 0 })
  const heldKeys = useRef(new Set<string>())
  const heldButtons = useRef(new Set<ScreenButton>())
  const [focused, setFocused] = useState(false)
  const panel = useMeasuredSize(containerRef, onSizeChange)

  const sourceWidth = frame?.header.sourceWidth ?? 0
  const sourceHeight = frame?.header.sourceHeight ?? 0
  const rect: FitRect = useMemo(() => {
    const source = { width: sourceWidth, height: sourceHeight }
    return scale === "actual" ? actualSizeRect(source, panel.dpr) : fitRect(panel, source)
  }, [scale, panel, sourceWidth, sourceHeight])
  const canvasSize = useMemo(
    () => (scale === "actual" ? { width: rect.width, height: rect.height, dpr: panel.dpr } : panel),
    [scale, rect, panel],
  )
  usePaintedFrame(canvasRef, frame, canvasSize, rect)

  const normalizedAt = useCallback((clientX: number, clientY: number, clamp: boolean) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const point = toDevicePoint(clientX, clientY, canvas.getBoundingClientRect(), rect, { clamp })
    return point && normalizedPoint(point, { width: sourceWidth, height: sourceHeight })
  }, [rect, sourceWidth, sourceHeight])

  function moveTo(clientX: number, clientY: number, clamp: boolean): ScreenInputEvent[] {
    const point = normalizedAt(clientX, clientY, clamp)
    return point ? [{ type: "move", x: point.x, y: point.y }] : []
  }

  function flushMove(): void {
    if (moveFrame.current !== null) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    const pending = pendingMove.current
    pendingMove.current = null
    if (pending) input(moveTo(pending.clientX, pending.clientY, dragging.current))
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>): void {
    pendingMove.current = { clientX: event.clientX, clientY: event.clientY }
    if (moveFrame.current !== null) return
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = null
      flushMove()
    })
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>): void {
    event.currentTarget.focus()
    event.preventDefault()
    const button = screenButton(event.button)
    const move = moveTo(event.clientX, event.clientY, false)
    if (!button || move.length === 0) return
    pendingMove.current = null
    event.currentTarget.setPointerCapture(event.pointerId)
    dragging.current = true
    heldButtons.current.add(button)
    input([...move, { type: "button", button, action: "down" }])
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>): void {
    flushMove()
    dragging.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const button = screenButton(event.button)
    if (!button || !heldButtons.current.delete(button)) return
    input([...moveTo(event.clientX, event.clientY, true), { type: "button", button, action: "up" }])
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLCanvasElement>): void {
    event.stopPropagation()
    if (isReleaseShortcut(event)) {
      event.preventDefault()
      event.currentTarget.blur()
      return
    }
    event.preventDefault()
    if (!event.code) return
    heldKeys.current.add(event.code)
    input([{ type: "key", code: event.code, action: "down" }])
  }

  function handleKeyUp(event: ReactKeyboardEvent<HTMLCanvasElement>): void {
    event.stopPropagation()
    event.preventDefault()
    if (!heldKeys.current.delete(event.code)) return
    input([{ type: "key", code: event.code, action: "up" }])
  }

  // A shortcut the OS takes (Alt+Tab) and the release shortcut both leave
  // without a key up, so the other machine would go on holding the modifier.
  const releaseHeld = useCallback(() => {
    const events: ScreenInputEvent[] = [
      ...[...heldKeys.current].map((code): ScreenInputEvent => ({ type: "key", code, action: "up" })),
      ...[...heldButtons.current].map((button): ScreenInputEvent => ({ type: "button", button, action: "up" })),
    ]
    heldKeys.current.clear()
    heldButtons.current.clear()
    dragging.current = false
    input(events)
  }, [input])

  useEffect(() => {
    if (!control) return
    return () => {
      releaseHeld()
      setFocused(false)
    }
  }, [control, releaseHeld])

  useEffect(() => () => {
    if (moveFrame.current !== null) cancelAnimationFrame(moveFrame.current)
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !control) return
    // React attaches wheel passively at the root, so preventDefault needs a listener of our own.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const { dx, dy, remainder } = wheelNotches(wheel.current, event)
      wheel.current = remainder
      if (dx === 0 && dy === 0) return
      const point = normalizedAt(event.clientX, event.clientY, false)
      if (!point) return
      input([{ type: "move", x: point.x, y: point.y }, { type: "scroll", dx, dy }])
    }
    canvas.addEventListener("wheel", onWheel, { passive: false })
    return () => canvas.removeEventListener("wheel", onWheel)
  }, [control, input, normalizedAt])

  const pasteText = useCallback((text: string) => input([{ type: "text", text }]), [input])
  useFocusedPaste(focused && control, pasteText)

  const canvasStyle = scale === "actual" ? { width: rect.width, height: rect.height } : undefined

  return (
    <div ref={containerRef} className={cn("relative min-h-0 min-w-0 bg-muted/30", className)}>
      <div className={cn("absolute inset-0", scale === "actual" ? "overflow-auto" : "overflow-hidden")}>
        {control ? (
          <canvas
            ref={canvasRef}
            role="application"
            aria-label="Remote screen"
            tabIndex={0}
            style={canvasStyle}
            className={cn(
              "block cursor-default touch-none select-none outline-none",
              scale === "fit" && "size-full",
              focused && "ring-2 ring-ring ring-inset",
            )}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false)
              releaseHeld()
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onContextMenu={(event) => event.preventDefault()}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
          />
        ) : (
          <canvas
            ref={canvasRef}
            role="img"
            aria-label="Remote screen, view only"
            style={canvasStyle}
            className={cn("block cursor-default touch-none select-none", scale === "fit" && "size-full")}
          />
        )}
      </div>
      {children}
      {focused && control && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <span className="rounded-full bg-popover px-2 py-0.5 text-[10px] text-muted-foreground shadow-xs">
            {KEYBOARD_HINT}
          </span>
        </div>
      )}
    </div>
  )
}
