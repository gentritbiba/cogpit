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
  if (status.state === "connected") {
    const label = connectedLabel(status)
    return (
      <p className={cn("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground", className)} title={label}>
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
        <span className="truncate">{label}</span>
      </p>
    )
  }
  if (status.state === "expired") {
    return (
      <p className={cn("flex items-start gap-1.5 text-xs text-warning", className)}>
        <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0">{status.problem ?? "You were signed out."}</span>
      </p>
    )
  }
  return disconnected ? <p className={cn("text-xs text-muted-foreground", className)}>{disconnected}</p> : null
}
