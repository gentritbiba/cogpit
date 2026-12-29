import { useEffect, useState } from "react"
import { Check, UserRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useTokenUsage } from "@/hooks/useTokenUsage"
import { AccountDetails, AccountLimits } from "../AccountDetails"
import { fetchAccounts } from "@/hooks/useAgentAccounts"
import type { AgentKind } from "@/lib/agents"
import type { AgentAccountsReport } from "../../../shared/contracts/agentAccounts"

function CurrentLimit({ kind, id }: { kind: AgentKind; id: string }) {
  const { usage } = useTokenUsage(kind, id)
  return <AccountLimits usage={usage} compact />
}

export function AccountPicker({ kind, report, value, onChoose, handoff = false }: {
  kind: AgentKind
  report?: AgentAccountsReport | null
  value: string
  onChoose?: (id: string) => void
  handoff?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [details, setDetails] = useState<{ source: AgentAccountsReport; report: AgentAccountsReport }>()
  useEffect(() => {
    if (!open || !report?.administer) return
    let current = true
    void fetchAccounts(kind, true).then((data) => {
      if (current && data) setDetails({ source: report, report: data })
    }).catch(() => {})
    return () => { current = false }
  }, [kind, open, report])
  const listing = details && details.source === report ? details.report : report
  const options = listing?.accounts.filter((item) => !item.retired) ?? []
  const selected = options.find((item) => item.id === value)
  if (!selected || !onChoose) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button type="button" size="xs" variant="ghost" aria-label={`Account: ${selected.label}`} />}>
        <UserRound /><span className="max-w-28 truncate">{selected.label}</span>
        <CurrentLimit key={`${kind}:${value}`} kind={kind} id={value} />
      </PopoverTrigger>
      <PopoverContent side="top" className="w-80 max-w-[calc(100vw-1rem)] overflow-y-auto p-1.5">
        <p className="px-2 py-1 text-xs font-medium text-muted-foreground">{handoff && options.length > 1 ? "Continue with another account" : "Account for this session"}</p>
        {options.map((item) => (
          <Button type="button" variant="ghost" size="sm" className="h-auto w-full justify-start py-2" key={item.id}
            aria-pressed={item === selected}
            onClick={() => {
              setOpen(false)
              if (item !== selected) onChoose(item.id)
            }}>
            <Check className={item === selected ? "" : "invisible"} />
            <span className="flex min-w-0 flex-1 flex-col gap-1 text-left">
              <span className="flex flex-wrap items-center gap-2">
                <span className="truncate">{item.label}</span>
                <AccountLimits usage={item.usage} />
                {item.id === listing?.defaultId && <span className="ml-auto text-xs text-muted-foreground">Default</span>}
              </span>
              <AccountDetails account={item} />
            </span>
          </Button>
        ))}
        {options.length === 1 && report?.administer && <p className="px-2 py-1.5 text-xs text-muted-foreground">Add another account in Settings → Agents.</p>}
        {handoff && options.length > 1 && <p className="px-2 py-1.5 text-xs text-muted-foreground">Review the handoff before starting a new session with recent context.</p>}
      </PopoverContent>
    </Popover>
  )
}
