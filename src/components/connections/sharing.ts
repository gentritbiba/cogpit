import type { ConnectionSharing } from "@/edition/contract"
import { useEditionIdentity, useEditionUi } from "@/edition/hooks"

/** The edition's way of sharing connections among people, where the active device has one; null in personal Cogpit. */
export function useConnectionSharing(): ConnectionSharing | null {
  const { connectionSharing } = useEditionUi()
  const identity = useEditionIdentity()
  return connectionSharing?.isAvailable(identity) ? connectionSharing : null
}
