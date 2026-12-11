import { Bot, User } from "lucide-react"
import { presenceName } from "../../../shared/screen/presence"
import type { ScreenPresence } from "../../../shared/screen/types"

/** Who else is looking at or driving this screen right now. */
export function ScreenPresenceRow({ presence }: { presence: ScreenPresence[] }) {
  if (presence.length === 0) return null
  return (
    <ul aria-label="On this screen now" className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1 text-[11px]">
      {presence.map((entry) => {
        const Icon = entry.kind === "agent" ? Bot : User
        return (
          <li
            key={`${entry.kind}:${entry.sessionId ?? entry.label}:${entry.device ?? ""}`}
            className="flex min-w-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5"
          >
            <Icon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{presenceName(entry)}</span>
            <span className={entry.control ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}>
              {entry.control ? "controlling" : "watching"}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
