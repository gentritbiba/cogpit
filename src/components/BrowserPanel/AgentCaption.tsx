import { useEffect, useState } from "react"
import { Bot } from "lucide-react"
import { cn } from "@/lib/utils"

/**
 * What the agent just did to the page or screen on show. It sits over it
 * rather than beside it, so it costs no width, and fades out once the agent
 * stops — a caption that never left would read as if the agent were still
 * working. A new `stamp` brings it back.
 *
 * A scrim that fades out at both ends keeps it legible over a light page
 * without drawing a seam, and it stops short of the bottom edge, which is
 * where a site puts its own footer or cookie bar.
 */

/** How long a command stays on screen after the agent stops changing it. */
const LINGER_MS = 6_000

export interface AgentCaptionContent {
  stamp: string
  text: string
  /** A word after the text, such as "running". */
  status?: string
}

export function AgentCaption({ caption }: { caption: AgentCaptionContent | null }) {
  const [visible, setVisible] = useState(true)
  const stamp = caption?.stamp ?? null

  useEffect(() => {
    if (stamp === null) return
    setVisible(true)
    const timer = setTimeout(() => setVisible(false), LINGER_MS)
    return () => clearTimeout(timer)
  }, [stamp])

  if (!caption) return null

  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-0 flex justify-center px-2 pb-6 pt-8",
        "bg-gradient-to-t from-transparent via-background/70 to-transparent",
        "transition-opacity duration-700 motion-reduce:transition-none",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      <div className="flex min-w-0 items-center gap-2 rounded-full bg-popover px-3 py-1 text-xs shadow-xs">
        <Bot aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <code className="min-w-0 truncate font-mono text-[11px]">{caption.text}</code>
        {caption.status && <span className="shrink-0 text-muted-foreground">{caption.status}</span>}
      </div>
    </div>
  )
}
