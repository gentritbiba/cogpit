import type { AgentAccount, AgentAccountsReport } from "../../shared/contracts/agentAccounts"
import { isRecord } from "../../shared/objects"
import { quotaSourceFor } from "../../shared/session/agentQuota"
import type { AgentKind } from "../../shared/session/agent-descriptors"
import { orchestrationStore } from "../orchestration/storage"
import { runtimeFor } from "./runtimes"

async function withUsage(kind: AgentKind, item: AgentAccount): Promise<AgentAccount> {
  try {
    const snapshot = await runtimeFor(kind, item.id).describeRuntime(true)
    if (isRecord(snapshot)) {
      const account = isRecord(snapshot.account) ? snapshot.account : null
      const identity = isRecord(account?.account) ? account.account : account
      const email = typeof identity?.email === "string" ? identity.email : undefined
      return { ...item, email, usage: quotaSourceFor(kind).read(snapshot) }
    }
  } catch {
    // A signed-out or offline account can still be managed.
  }
  return { ...item, usage: null }
}

export async function agentAccounts(kind: AgentKind, administer: boolean, usage = false): Promise<AgentAccountsReport> {
  const store = orchestrationStore()
  const accounts: AgentAccount[] = [
    { id: "default", label: "System login" },
    ...store.instances().filter((item) => item.agent === kind && (administer || !item.retired))
      .map(({ id, label, retired }) => ({ id, label, retired })),
  ]
  return {
    defaultId: store.defaultAccount(kind),
    administer,
    accounts: administer && usage
      ? await Promise.all(accounts.map((item) => item.retired ? item : withUsage(kind, item)))
      : accounts,
  }
}
