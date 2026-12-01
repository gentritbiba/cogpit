import { useAppContextOptional } from "@/contexts/AppContext"
import { useOpenSession } from "@/contexts/SessionContext"
import { useEditionUi } from "@/edition/hooks"
import type { AgentKind } from "@/lib/agents"

interface EditionComposerControlsProps {
  agentKind: AgentKind
  isNewSession: boolean
  mobile?: boolean
  /** A main view opened, so whatever holds these controls can close. */
  onLeave?: () => void
}

/** The installed edition's own controls for the session being composed; personal edition has none. */
export function EditionComposerControls({ agentKind, isNewSession, mobile, onLeave }: EditionComposerControlsProps) {
  const { ComposerControls } = useEditionUi()
  const openSessionId = useOpenSession((open) => open?.sessionId ?? null)
  const dispatch = useAppContextOptional()?.dispatch
  if (!ComposerControls || !dispatch) return null

  return (
    <ComposerControls
      sessionId={isNewSession ? null : openSessionId}
      agentKind={agentKind}
      isNewSession={isNewSession}
      mobile={mobile}
      onOpenMainView={(id) => {
        onLeave?.()
        dispatch({ type: "OPEN_EXTENSION_VIEW", id })
      }}
    />
  )
}
