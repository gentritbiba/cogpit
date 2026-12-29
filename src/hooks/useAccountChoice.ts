import { useEffect, useState } from "react"
import type { ProviderInstance } from "../../shared/contracts/orchestration"
import { authFetch } from "@/lib/auth"
import type { AgentKind } from "@/lib/agents"
import { knownDefaultAccount, useAgentAvailability } from "@/lib/agents/availability"

/** The account a form starts the agent with: the chosen one, else the agent's default. */
export function useAccountChoice(agent: AgentKind, chosen: string | null) {
  const [instances, setInstances] = useState<ProviderInstance[]>([])
  const [failed, setFailed] = useState(false)
  const availability = useAgentAvailability()
  const instanceId = chosen ?? knownDefaultAccount(availability, agent)
  useEffect(() => {
    const controller = new AbortController()
    authFetch("/api/provider-instances", { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(`Accounts unavailable (${response.status})`)
      const { instances: listed } = await response.json() as { instances?: ProviderInstance[] }
      if (!controller.signal.aborted) setInstances(listed ?? [])
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])
  const accounts = instances.filter((instance) => instance.agent === agent && (!instance.retired || instance.id === instanceId))
  /** Whether the form can name the account it would use, and the server would take it. */
  const confirmed = instanceId === "default" || accounts.some((account) => account.id === instanceId && !account.retired)
  return { instanceId, instances, accounts, confirmed, failed }
}
