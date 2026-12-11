import { useEffect, useState } from "react"

/** How long the ring stays after an agent's input. */
const PING_MS = 1_600

/**
 * A ring where an agent's input just landed, so a click on the other machine
 * is seen happening rather than only its result. Keyed by the input, so each
 * new one mounts it afresh.
 */
export function ScreenPing({ left, top }: { left: number; top: number }) {
  const [visible, setVisible] = useState(true)

  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), PING_MS)
    return () => clearTimeout(timer)
  }, [])

  if (!visible) return null
  return (
    <span
      data-testid="screen-ping"
      aria-hidden
      className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2"
      style={{ left, top }}
    >
      <span className="absolute inset-0 rounded-full bg-sky-500/40 animate-ping motion-reduce:animate-none" />
      <span className="absolute inset-2 rounded-full bg-sky-500 ring-2 ring-background" />
    </span>
  )
}
