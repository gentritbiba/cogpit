import { useState } from "react"
import { ScreenShare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useScreenEvents } from "@/hooks/useScreenEvents"
import { LOCAL_DEVICE_ID } from "@/lib/device"
import { stopScreenSharing } from "@/lib/screenApi"
import { cn } from "@/lib/utils"
import { presenceSentence } from "../../shared/screen/presence"

/**
 * Says so in every window while anyone sees or drives this computer's screen,
 * with Stop, which turns sharing off and drops them all. Always this machine's
 * own state, whichever machine the window shows.
 */
export function ScreenShareBanner() {
  const state = useScreenEvents(LOCAL_DEVICE_ID)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const presence = state?.presence ?? []
  if (presence.length === 0) return null

  async function stop(): Promise<void> {
    setStopping(true)
    setError(null)
    const result = await stopScreenSharing(LOCAL_DEVICE_ID)
    setStopping(false)
    if (!result.ok) setError(result.error)
  }

  const controlled = presence.some((entry) => entry.control)
  return (
    // Bottom left keeps it clear of headers, toolbars and the composer, and above a phone's bottom navigation.
    <div className="pointer-events-none fixed bottom-20 left-3 z-50 flex w-[min(19rem,calc(100vw-1.5rem))] sm:bottom-3">
      <div
        role="status"
        className={cn(
          "pointer-events-auto flex min-w-0 items-center gap-2 rounded-xl border bg-popover py-1.5 pr-1.5 pl-3 text-xs shadow-md",
          controlled && "border-amber-500/50",
        )}
      >
        <ScreenShare aria-hidden className={cn("size-3.5 shrink-0", controlled ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")} />
        {/* The error stays here rather than in a toast, which a full-screen Screen panel would hide. */}
        <span className="min-w-0 flex-1">
          <span className="line-clamp-3">{presenceSentence(presence)}</span>
          {error && <span role="alert" className="mt-0.5 block text-destructive">Could not stop screen sharing: {error}</span>}
        </span>
        <Button variant="destructive" size="xs" disabled={stopping} onClick={() => void stop()}>
          Stop
        </Button>
      </div>
    </div>
  )
}
