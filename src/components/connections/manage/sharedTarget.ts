import type { AdminConnector, ConnectionStatus, ConnectorPreset, MyConnection } from "../../../../shared/contracts/connections"
import type { ConnectTarget } from "../useConnect"

export const SIGNED_OUT: ConnectionStatus = { state: "disconnected", account: null, connectedAt: null, problem: null }

/** Where to find a preset's API key; null for one that takes none. */
export function presetKeyHelp(preset: ConnectorPreset | null): MyConnection["keyHelp"] {
  return preset?.auth.type === "key" ? { text: preset.auth.help, url: preset.auth.helpUrl } : null
}

/** The team's login of a shared connector, as something to sign in to. */
export function sharedTarget(connector: AdminConnector, keyHelp: MyConnection["keyHelp"]): ConnectTarget {
  return {
    id: connector.id,
    name: connector.name,
    auth: connector.auth.type,
    status: connector.shared ?? SIGNED_OUT,
    keyHelp,
  }
}
