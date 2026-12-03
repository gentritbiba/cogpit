import { Plug } from "lucide-react"
import type { EditionIdentity, EditionMainView } from "@/edition/contract"
import { ConnectionsView } from "./ConnectionsView"
import { takeStartHash } from "./startHash"

export const CONNECTIONS_VIEW_ID = "connections"

/** The owner of a personal server, and every signed-in account of a server with accounts, has connections of their own. */
export function canUseConnections(identity: EditionIdentity): boolean {
  return identity.edition === "personal" || identity.user !== null
}

/** Where everyone connects their accounts, and whoever manages connections chooses what there is to connect. */
export const CONNECTIONS_VIEW: EditionMainView = {
  id: CONNECTIONS_VIEW_ID,
  label: "Connections",
  icon: Plug,
  keywords: "connect accounts sign in services integrations google gmail slack clickup analytics tools",
  isAvailable: canUseConnections,
  openOnStart: takeStartHash,
  locksSwipe: true,
  Component: ConnectionsView,
}
