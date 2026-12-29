import type { AgentAccount } from "../../shared/contracts/agentAccounts"
import type { UsageData } from "../../shared/session/agentQuota"

export function AccountLimits({ usage, compact = false }: { usage?: UsageData | null; compact?: boolean }) {
  if (!usage) return null
  const buckets = [usage.sevenDay, usage.fiveHour]
  return <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
    {buckets.map((bucket, index) => {
      if (!bucket || (compact && index === 1 && usage.sevenDay)) return null
      const window = bucket.label?.replace(/^(\d+)-day$/, "$1d").replace(/^(\d+)-hour$/, "$1h") ?? (index ? "5h" : "7d")
      const percent = Math.round(bucket.utilization)
      const reset = bucket.resetsAt ? ` · Resets ${new Date(bucket.resetsAt).toLocaleString()}` : ""
      return (
        <span key={index} title={`${window} · ${percent}% used${reset}`}
          className={`whitespace-nowrap text-xs font-normal tabular-nums ${percent >= 90 ? "text-destructive" : percent >= 75 ? "text-warning" : "text-muted-foreground"}`}>
          {window} {percent}% used
        </span>
      )
    })}
  </span>
}

export function AccountDetails({ account }: { account: AgentAccount }) {
  const { usage, email } = account
  const reset = usage?.sevenDay?.resetsAt ?? usage?.fiveHour?.resetsAt
  return <>
    {email && <span className="truncate text-xs font-normal text-muted-foreground">{email}</span>}
    {reset && <span className="text-xs font-normal text-muted-foreground">Resets {new Date(reset).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}</span>}
    {usage === null && <span className="text-xs text-muted-foreground">Usage unavailable</span>}
  </>
}
