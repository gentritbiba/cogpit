import type { UsageData } from "../session/agentQuota"

export interface AgentAccount {
  id: string
  label: string
  retired?: boolean
  email?: string
  usage?: UsageData | null
}

export interface AgentAccountsReport {
  defaultId: string
  accounts: AgentAccount[]
  administer: boolean
}
