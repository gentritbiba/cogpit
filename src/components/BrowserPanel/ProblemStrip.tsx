import { TriangleAlert, X } from "lucide-react"
import { Button } from "@/components/ui/button"

/** A dismissible failure line above a live view, so the view itself stays on screen. */
export function ProblemStrip({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">
      <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{message}</span>
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
        <X data-icon="inline-start" />
      </Button>
    </div>
  )
}
