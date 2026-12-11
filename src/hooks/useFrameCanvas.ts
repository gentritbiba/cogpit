import { useEffect, useRef, useState, type RefObject } from "react"
import { releaseFrame } from "@/lib/frameSink"

/**
 * The canvas half the Browser and Screen viewports share: measure the box the
 * stream is shown in, and paint each frame once, on receipt. A frame handed
 * over belongs to the viewport until it is replaced, because the paint happens
 * an effect later than the hand-over and a closed bitmap throws.
 */

export interface CanvasSize {
  width: number
  height: number
  dpr: number
}

export interface PaintRect {
  x: number
  y: number
  width: number
  height: number
}

const RESIZE_DEBOUNCE_MS = 150

/** The element's CSS size and the device pixel ratio; `onSizeChange` hears it once it settles. */
export function useMeasuredSize(
  ref: RefObject<HTMLElement | null>,
  onSizeChange: (width: number, height: number, dpr: number) => void,
): CanvasSize {
  const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0, dpr: 1 })
  const onSizeChangeRef = useRef(onSizeChange)
  useEffect(() => {
    onSizeChangeRef.current = onSizeChange
  }, [onSizeChange])

  useEffect(() => {
    const element = ref.current
    if (!element) return
    let timer: ReturnType<typeof setTimeout> | null = null

    const measure = () => {
      const rect = element.getBoundingClientRect()
      const width = Math.round(rect.width)
      const height = Math.round(rect.height)
      const dpr = window.devicePixelRatio || 1
      setSize((previous) => (
        previous.width === width && previous.height === height && previous.dpr === dpr
          ? previous
          : { width, height, dpr }
      ))
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (width > 0 && height > 0) onSizeChangeRef.current(width, height, dpr)
      }, RESIZE_DEBOUNCE_MS)
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      observer.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [ref])

  return size
}

/** A frame closed by another path would throw here and take the panel down with it. */
function paint(context: CanvasRenderingContext2D, image: CanvasImageSource, rect: PaintRect): void {
  try {
    context.drawImage(image, rect.x, rect.y, rect.width, rect.height)
  } catch {
    // A closed bitmap costs one frame; the next one paints.
  }
}

/** Sizes the canvas backing store to `size` at its pixel ratio and paints `frame` into `rect`; frees each frame once replaced. */
export function usePaintedFrame(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  frame: { bitmap: ImageBitmap } | null,
  size: CanvasSize,
  rect: PaintRect,
): void {
  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context) return

    const backingWidth = Math.round(size.width * size.dpr)
    const backingHeight = Math.round(size.height * size.dpr)
    if (canvas.width !== backingWidth) canvas.width = backingWidth
    if (canvas.height !== backingHeight) canvas.height = backingHeight
    context.setTransform(size.dpr, 0, 0, size.dpr, 0, 0)
    context.clearRect(0, 0, size.width, size.height)

    if (!frame || rect.width <= 0 || rect.height <= 0) return
    paint(context, frame.bitmap, rect)
  }, [canvasRef, frame, rect, size])

  // Freed after the paint above, and never while one pends.
  useEffect(() => () => releaseFrame(frame), [frame])
}
