import { useEffect, useState } from "react"
import { refreshAgentAvailability } from "@/lib/agents/availability"
import { authFetch } from "@/lib/auth"
import { deviceScopedKey } from "@/lib/device"
import { readError } from "@/lib/httpJson"
import type { AgentAccountsReport } from "../../shared/contracts/agentAccounts"
import { descriptorFor, type AgentKind } from "../../shared/session/agent-descriptors"

const changed = "cogpit-accounts-changed"

export async function fetchAccounts(kind: AgentKind, usage = false): Promise<AgentAccountsReport | null> {
  if (!descriptorFor(kind).capabilities.accountSwitching) return null
  const res = await authFetch(`/api/agent-accounts/${kind}${usage ? "?usage=1" : ""}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(await readError(res, "Unable to load accounts"))
  const data = await res.json()
  return Array.isArray(data?.accounts) && data.defaultId ? data : null
}

export async function updateAccount(kind: AgentKind, action: "create" | "switch" | "remove" | "restore", value: string) {
  const url = action === "switch" ? `/api/agent-accounts/${kind}/switch` : "/api/provider-instances"
  const res = await authFetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(action === "create" ? { action, agent: kind, label: value } : { action, instanceId: value }),
  })
  if (!res.ok) throw new Error(await readError(res, "Unable to update account"))
  const result = await res.json()
  if (action === "switch") await refreshAgentAvailability()
  window.dispatchEvent(new Event(changed))
  return result as { instance?: { id: string } }
}

export function useAgentAccounts(kind: AgentKind, usage = false) {
  const key = deviceScopedKey(`accounts-${kind}`)
  const [state, setState] = useState<{ key: string; report?: AgentAccountsReport | null; error?: string }>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1)
    window.addEventListener(changed, refresh)
    return () => window.removeEventListener(changed, refresh)
  }, [])
  useEffect(() => {
    let current = true
    async function load() {
      try {
        const report = await fetchAccounts(kind)
        if (!current) return
        setState({ key, report })
        if (usage && report?.administer) {
          const detailed = await fetchAccounts(kind, true)
          if (current && detailed) setState({ key, report: detailed })
        }
      } catch (err) {
        if (current) setState({ key, error: err instanceof Error ? err.message : "Unable to load accounts" })
      }
    }
    void load()
    return () => { current = false }
  }, [key, kind, revision, usage])
  return { report: state?.key === key ? state.report : undefined, error: state?.key === key ? state.error : undefined, refresh: () => setRevision((value) => value + 1) }
}
