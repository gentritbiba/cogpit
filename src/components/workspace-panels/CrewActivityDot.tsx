import { cn } from "@/lib/utils"
import type { OpenSessionCrew } from "@/plugin-api"

/** The dot on a Crew control: amber when members are blocked, green while they run, blue for unread results. */
export function CrewActivityDot({ crew, active = false }: { crew: OpenSessionCrew | null | undefined; active?: boolean }) {
  if (!crew) return null
  const { needsYou, working, unreadFinished = 0 } = crew
  if (!needsYou && !working && (!unreadFinished || active)) return null
  const label = [needsYou && `${needsYou} blocked`, working && `${working} running`, unreadFinished && `${unreadFinished} finished, unread`]
    .filter(Boolean).join(" · ")
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className={cn(
        "absolute right-0.5 top-0.5 size-1.5 rounded-full ring-2 ring-background",
        needsYou ? "bg-warning" : working ? "bg-success" : "bg-info",
      )}
    />
  )
}
