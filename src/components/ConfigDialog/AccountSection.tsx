import { useState } from "react"
import { Archive, LogIn, Plus, RefreshCw, Users } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import { FieldDescription } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { updateAccount, useAgentAccounts } from "@/hooks/useAgentAccounts"
import { startAgentSignIn, useCanRunSignIn, useSignInCommand } from "@/lib/agents/signIn"
import { AccountDetails, AccountLimits } from "../AccountDetails"
import { descriptorFor, type AgentKind } from "../../../shared/session/agent-descriptors"
import { SectionTrigger } from "./SectionTrigger"

export function AccountSection({ kind, disabled, onSignInStarted }: {
  kind: AgentKind
  disabled: boolean
  onSignInStarted?: () => void
}) {
  const { displayName } = descriptorFor(kind)
  const [open, setOpen] = useState(false)
  const { report, error, refresh } = useAgentAccounts(kind, open)
  const [label, setLabel] = useState("")
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState("")
  const [manual, setManual] = useState<string | null>(null)
  const canRun = useCanRunSignIn()
  const command = useSignInCommand({ kind, instanceId: manual === "default" ? null : manual })
  const accounts = report?.accounts ?? []
  const active = accounts.find((item) => item.id === report?.defaultId)
  const count = accounts.filter((item) => !item.retired).length
  const editable = report?.administer && !disabled

  function signIn(id: string) {
    if (canRun && startAgentSignIn({ kind, instanceId: id === "default" ? null : id })) onSignInStarted?.()
    else setManual(id)
  }

  async function change(action: Parameters<typeof updateAccount>[1], value: string) {
    setBusy(true)
    setProblem("")
    setManual(null)
    try {
      if (action === "create" && accounts.some((item) => item.label.toLowerCase() === value.toLowerCase())) {
        throw new Error("Choose a different account name.")
      }
      const result = await updateAccount(kind, action, value)
      if (result.instance) {
        setLabel("")
        signIn(result.instance.id)
      }
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "Unable to update account")
    } finally {
      setBusy(false)
    }
  }

  if (!report && !error) return null
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-2">
      <SectionTrigger icon={Users} title={`${displayName} accounts`} open={open}
        summary={active ? `${active.label} · ${count} account${count === 1 ? "" : "s"}` : "Unavailable"} />
      <CollapsibleContent className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <FieldDescription>New sessions use the default unless you choose another account. Open sessions keep their login.</FieldDescription>
          <Button variant="ghost" size="icon-xs" type="button" aria-label="Refresh accounts" onClick={refresh}><RefreshCw /></Button>
        </div>
        {report && <ul className="divide-y rounded-lg border">
          {accounts.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <div className="flex min-w-32 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium" title={item.label}>{item.label}</span>
                  <AccountLimits usage={item.usage} />
                  {item === active && <Badge>Default</Badge>}
                  {item.retired && <Badge variant="outline">Archived</Badge>}
                </div>
                <AccountDetails account={item} />
              </div>
              {editable && (item.retired
                ? <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => void change("restore", item.id)}>Restore</Button>
                : <div className="flex items-center gap-1">
                  {item !== active && <Button type="button" size="xs" variant="outline" disabled={busy} aria-label={`Make ${item.label} default`} onClick={() => void change("switch", item.id)}>Make default</Button>}
                  <Button type="button" variant="ghost" size="xs" disabled={busy} aria-label={`Sign in to ${item.label}`} onClick={() => signIn(item.id)}><LogIn /> Sign in</Button>
                  {item !== active && item.id !== "default" && <Button type="button" variant="ghost" size="icon-xs" disabled={busy} aria-label={`Archive ${item.label}`} title="Archive account and keep history" onClick={() => void change("remove", item.id)}><Archive /></Button>}
                </div>)}
            </li>
          ))}
        </ul>}
        {editable && <div className="flex gap-2">
          <Input aria-label="Account name" placeholder="Account name, e.g. Work" maxLength={80} value={label}
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                if (!busy && label.trim()) void change("create", label.trim())
              }
            }} />
          <Button type="button" size="sm" disabled={busy || !label.trim()} onClick={() => void change("create", label.trim())}>
            <Plus /> Add account
          </Button>
        </div>}
        {manual && <FieldDescription>Run this in a terminal on this computer to sign in.<code className="block select-all break-all">{command ?? "Loading sign-in command…"}</code></FieldDescription>}
        {(problem || error) && <p role="alert" className="text-xs text-destructive">{problem || error}</p>}
      </CollapsibleContent>
    </Collapsible>
  )
}
