import { useState } from "react"
import { ScreenShare } from "lucide-react"
import { toast } from "sonner"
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
  const presence = state?.presence ?? []
  if (presence.length === 0) return null

  async function stop(): Promise<void> {
    setStopping(true)
    const result = await stopScreenSharing(LOCAL_DEVICE_ID)
    setStopping(false)
    if (!result.ok) toast.error(`Could not stop screen sharing: ${result.error}`)
  }

  const controlled = presence.some((entry) => entry.control)
  return (
    <div className="pointer-events-none fixed inset-x-3 top-2 z-50 flex justify-center">
      <div
        role="status"
        className={cn(
          "pointer-events-auto flex max-w-2xl min-w-0 items-center gap-2 rounded-full border bg-popover py-1 pr-1 pl-3 text-xs shadow-md",
          controlled && "border-amber-500/50",
        )}
      >
        <ScreenShare aria-hidden className={cn("size-3.5 shrink-0", controlled ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")} />
        <span className="min-w-0 truncate">{presenceSentence(presence)}</span>
        <Button variant="destructive" size="xs" disabled={stopping} onClick={() => void stop()}>
          Stop
        </Button>
      </div>
    </div>
  )
}
