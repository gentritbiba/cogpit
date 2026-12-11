/**
 * Turns streamed JPEGs into bitmaps in arrival order. Decodes run in parallel
 * and can resolve out of order, so a frame older than the one already shown
 * is freed instead of shown, and so is anything that resolves after `close()`.
 * A shown frame belongs to whoever paints it until a newer one replaces it;
 * the sink then frees it a little later, by when its paint has long run, which
 * covers a frame React replaced before ever committing it.
 */

export interface FrameSink<Frame extends { bitmap: ImageBitmap }> {
  /** `settled` runs once the decode finishes, shown or not. */
  push: (jpeg: Uint8Array, build: (bitmap: ImageBitmap) => Frame, settled?: () => void) => void
  close: () => void
}

const RETIRE_AFTER_MS = 1_000

export function createFrameSink<Frame extends { bitmap: ImageBitmap }>(
  show: (frame: Frame) => void,
): FrameSink<Frame> {
  let alive = true
  let issued = 0
  let applied = 0
  let current: Frame | null = null

  return {
    push(jpeg, build, settled) {
      const sequence = ++issued
      const blob = new Blob([jpeg], { type: "image/jpeg" })
      void createImageBitmap(blob).then(
        (bitmap) => {
          if (!alive || sequence <= applied) {
            bitmap.close()
          } else {
            applied = sequence
            const previous = current
            current = build(bitmap)
            show(current)
            if (previous) setTimeout(() => releaseFrame(previous), RETIRE_AFTER_MS)
          }
          settled?.()
        },
        () => settled?.(),
      )
    },
    close() {
      alive = false
    },
  }
}

/**
 * A frame holds a decoder resource. A hook frees the frames it never shows;
 * a frame it hands out belongs to whoever paints it, which frees it once it is
 * off screen — a bitmap closed while a paint is still pending throws.
 */
export function releaseFrame(frame: { bitmap: ImageBitmap } | null): void {
  frame?.bitmap.close()
}
