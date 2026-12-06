import { ConnectionsChip } from "@/components/connections/composer/ConnectionsChip"
import { CONNECTIONS_VIEW_ID } from "@/components/connections/registration"
import { useAppContextOptional } from "@/contexts/AppContext"
import { useOpenSession } from "@/contexts/SessionContext"
import type { AgentKind } from "@/lib/agents"

interface ComposerConnectionsProps {
  agentKind: AgentKind
  isNewSession: boolean
  mobile?: boolean
  /** Connections opened, so whatever holds these controls can close. */
  onLeave?: () => void
}

/** The connections of the session being composed, and the way to all of them. */
export function ComposerConnections({ agentKind, isNewSession, mobile, onLeave }: ComposerConnectionsProps) {
  const openSessionId = useOpenSession((open) => open?.sessionId ?? null)
  const dispatch = useAppContextOptional()?.dispatch
  if (!dispatch) return null

  return (
    <ConnectionsChip
      sessionId={isNewSession ? null : openSessionId}
      agentKind={agentKind}
      isNewSession={isNewSession}
      mobile={mobile}
      onOpenConnections={() => {
        onLeave?.()
        dispatch({ type: "OPEN_EXTENSION_VIEW", id: CONNECTIONS_VIEW_ID })
      }}
    />
  )
}
