import { TriangleAlert } from "lucide-react"
import { cn } from "@/lib/utils"
import type { ConnectionStatus } from "../../../shared/contracts/connections"
import { connectedLabel } from "./model"

interface ConnectionStatusLineProps {
  status: ConnectionStatus
  /** Said while nobody is signed in. */
  disconnected?: string
  className?: string
}

/** How a login stands, in one line. */
export function ConnectionStatusLine({ status, disconnected, className }: ConnectionStatusLineProps) {
  if (status.state === "connected" && status.problem === null) {
    const label = connectedLabel(status)
    return (
      <p className={cn("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground", className)} title={label}>
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
        <span className="truncate">{label}</span>
      </p>
    )
  }
  if (status.state !== "disconnected") {
    const problem = status.state === "connected" ? `${connectedLabel(status)}, but it does not work yet. ${status.problem}` : status.problem ?? "You were signed out."
    return (
      <p className={cn("flex items-start gap-1.5 text-xs text-warning", className)}>
        <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{problem}</span>
      </p>
    )
  }
  return disconnected ? <p className={cn("text-xs text-muted-foreground", className)}>{disconnected}</p> : null
}
