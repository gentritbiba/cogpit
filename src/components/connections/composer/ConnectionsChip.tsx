import { useState } from "react"
import { Plug } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { useEditionIdentity } from "@/edition/hooks"
import { capabilitiesFor, type AgentKind } from "@/lib/agents"
import { CHIP_LABEL, PickerChip, PickerPanel, PickerSectionLabel, pickerSideFor } from "@/components/ChatInput/settings/PickerShell"
import type { SessionConnection, SessionConnectionsResponse } from "../../../../shared/contracts/connections"
import { sessionConnectionsPath } from "../api"
import { useConnectionsResource } from "../changes"
import { useConnectionsApi } from "../connectionsApi"
import { hasExpired, needsSignIn, signsInTo } from "../model"
import { canUseConnections } from "../registration"
import { SessionConnectionRow } from "./SessionConnectionRow"
import { useSessionSwitches } from "./useSessionSwitches"

export interface ConnectionsChipProps {
  /** Null while no session has started yet. */
  sessionId: string | null
  agentKind: AgentKind
  isNewSession: boolean
  onOpenConnections: () => void
  /** A section of the mobile settings sheet rather than a chip in the composer's row. */
  mobile?: boolean
}

/** What the session's agent may reach, and turning it off for this session. */
export function ConnectionsChip(props: ConnectionsChipProps) {
  const supported = useConnectionsApi()
  const offered = canUseConnections(useEditionIdentity()) && capabilitiesFor(props.agentKind).connections && supported === true
  if (!offered) return null
  const path = sessionConnectionsPath(props.sessionId, props.agentKind)
  return <SessionConnections key={path} path={path} {...props} />
}

interface SessionConnectionsProps extends ConnectionsChipProps {
  path: string
}

/** Mounted per session, so one's switches never show in another. */
function SessionConnections({ path, sessionId, isNewSession, onOpenConnections, mobile }: SessionConnectionsProps) {
  const resource = useConnectionsResource<SessionConnectionsResponse>(path)
  const { connections, change } = useSessionSwitches(sessionId, resource)
  const manages = resource.data?.manage === true
  const [open, setOpen] = useState(false)
  if (connections.length === 0) return null

  const canSwitch = sessionId !== null && resource.data?.canSwitch === true
  const list = (
    <ul aria-label="Connections" className="flex flex-col">
      {connections.map((connection) => (
        <SessionConnectionRow
          key={connection.id}
          connection={connection}
          canSignIn={signsInTo(connection, manages)}
          manages={manages}
          onSwitch={canSwitch ? (on) => change(connection.id, on) : undefined}
        />
      ))}
    </ul>
  )
  const manage = () => {
    setOpen(false)
    onOpenConnections()
  }

  if (mobile) {
    return (
      <section aria-labelledby="mobile-connections" className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <h3 id="mobile-connections" className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Connections
          </h3>
          <Button variant="ghost" size="xs" onClick={manage}>Manage</Button>
        </div>
        <div className="-mx-2">{list}</div>
      </section>
    )
  }

  const usable = connections.filter(isUsable).length
  const label = usable > 0 ? `Connections ${usable}` : "Connections"
  const expired = connections.some((connection) => connection.on && hasExpired(connection, manages))
  return (
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={(
          <PickerChip
            aria-label={expired ? `${label}, one needs you to sign in again` : label}
            title={label}
            // A phone's composer has its own list; the home's row has no room for another chip there.
            className="max-sm:hidden"
          />
        )}
      >
        <span className="relative">
          <Plug data-icon="inline-start" />
          {expired && <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning" />}
        </span>
        <span className={CHIP_LABEL}>{label}</span>
      </PopoverTrigger>
      <PickerPanel side={pickerSideFor(isNewSession)} aria-label="Connections" className="w-[22rem] max-w-[calc(100vw-1rem)]">
        <PickerSectionLabel className="px-3.5 pt-3">
          {canSwitch ? "Agents in this session can use" : "Connections"}
        </PickerSectionLabel>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5">{list}</div>
        <div className="shrink-0 border-t p-1.5">
          <Button variant="ghost" size="sm" className="w-full justify-start text-muted-foreground" onClick={manage}>
            Manage connections
          </Button>
        </div>
      </PickerPanel>
    </Popover>
  )
}

/** On in the session, with someone signed in. */
function isUsable(connection: SessionConnection): boolean {
  return connection.on && connection.ready && (!needsSignIn(connection) || connection.status.state === "connected")
}
