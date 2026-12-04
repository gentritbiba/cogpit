import { useId, useState, type ReactNode } from "react"
import { Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { useEditionIdentity } from "@/edition/hooks"
import type { AdminConnectionsResponse, ConnectorPreset, MyConnection } from "../../../shared/contracts/connections"
import { ADMIN_CONNECTIONS_PATH } from "./api"
import { useConnectionsResource, useMyConnections } from "./changes"
import { useConnectionsApi } from "./connectionsApi"
import { ConnectButton, ConnectProgress } from "./ConnectControls"
import { ConnectionIcon } from "./ConnectionIcon"
import { ConnectionStatusLine } from "./ConnectionStatusLine"
import { addsDirectly, awaitsCaller, connectedLabel, needsSignIn } from "./model"
import { PresetConnectButton, PresetConnectProgress } from "./PresetConnectControls"
import { canUseConnections } from "./registration"
import { servicesToAdd } from "./ServicesToConnect"
import { useConnect } from "./useConnect"
import { usePresetConnect, type PresetSetup } from "./usePresetConnect"

const MAX_ROWS = 5
/** The services offered on the home before anyone added them, where the caller adds them by connecting. */
const COMMON_SERVICES: readonly string[] = ["google", "clickup", "notion", "slack"]
const DISMISSED_KEY = "cogpit-connect-tools-dismissed"

function wasDismissed(userId: string): boolean {
  try {
    return localStorage.getItem(`${DISMISSED_KEY}:${userId}`) !== null
  } catch {
    return false
  }
}

function keepDismissed(userId: string): void {
  try {
    localStorage.setItem(`${DISMISSED_KEY}:${userId}`, "1")
  } catch {
    // Without storage it stays away for this page's lifetime.
  }
}

/** The caller's own account, still to sign in to. A shared one is for whoever manages connections, in Connections. */
function isWaiting(connection: MyConnection): boolean {
  return awaitsCaller(connection, false)
}

function readyLabel(connection: MyConnection): string {
  if (connection.kind === "shared") return "Ready · shared by your team"
  return needsSignIn(connection) ? connectedLabel(connection.status) : "Ready"
}

interface ConnectToolsCardProps {
  onOpenConnections: () => void
}

/** On the home: the accounts a person has still to connect, until they have or say not now. */
export function ConnectToolsCard({ onOpenConnections }: ConnectToolsCardProps) {
  const identity = useEditionIdentity()
  const supported = useConnectionsApi()
  if (!canUseConnections(identity) || supported !== true) return null
  // A personal server's owner has no account, and the choice is theirs alone.
  const id = identity.user?.id ?? "owner"
  return <UntilDismissed key={id} userId={id} onOpenConnections={onOpenConnections} />
}

/** Mounted per person, whose choice it is. */
function UntilDismissed({ userId, onOpenConnections }: ConnectToolsCardProps & { userId: string }) {
  const [dismissed, setDismissed] = useState(() => wasDismissed(userId))
  if (dismissed) return null
  return (
    <ToolsToConnect
      onDismiss={() => {
        keepDismissed(userId)
        setDismissed(true)
      }}
      onOpenConnections={onOpenConnections}
    />
  )
}

type CardProps = ConnectToolsCardProps & { onDismiss: () => void }

function ToolsToConnect(props: CardProps) {
  const mine = useMyConnections().data
  if (!mine) return null
  if (addsDirectly(mine)) return <WithCommonServices connections={mine.connections} shared={mine.shared} {...props} />
  return <ToolsCard connections={mine.connections} services={[]} setup={null} {...props} />
}

/** Mounted only where the caller adds services by connecting them, so only they read what there is to add. */
function WithCommonServices({ connections, shared, ...props }: CardProps & { connections: readonly MyConnection[]; shared: boolean }) {
  const admin = useConnectionsResource<AdminConnectionsResponse>(ADMIN_CONNECTIONS_PATH).data
  const setup = admin && { ...admin, shared }
  const common = setup?.presets.filter(({ id }) => COMMON_SERVICES.includes(id)) ?? []
  const services = setup ? servicesToAdd(common, [...setup.connectors, ...connections]) : []
  return <ToolsCard connections={connections} services={services} setup={setup} {...props} />
}

interface ToolsCardProps extends CardProps {
  connections: readonly MyConnection[]
  /** Common services not added yet, each a click from connected. */
  services: readonly ConnectorPreset[]
  setup: PresetSetup | null
}

function ToolsCard({ connections, services, setup, onDismiss, onOpenConnections }: ToolsCardProps) {
  const id = useId()
  const waiting = connections.filter(isWaiting)
  if (waiting.length === 0 && services.length === 0) return null

  const ready = connections.filter((connection) => connection.ready && connection.status.state === "connected")
  const rows = [
    ...waiting.map((connection) => <ToolRow key={connection.id} connection={connection} />),
    ...(setup ? services.map((service) => <ServiceRow key={`service-${service.id}`} preset={service} setup={setup} />) : []),
    ...ready.map((connection) => <ToolRow key={connection.id} connection={connection} />),
  ]
  const more = rows.length - MAX_ROWS

  return (
    <Card size="sm" role="region" aria-labelledby={id} className="w-full text-left">
      <CardHeader>
        <CardTitle id={id}>Connect the tools you use</CardTitle>
        <CardDescription>Cogpit can then work with them for you. You only do this once.</CardDescription>
        <CardAction>
          <Button variant="ghost" size="xs" onClick={onDismiss}>Not now</Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <ul className="divide-y">
          {rows.slice(0, MAX_ROWS)}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-x-4 text-xs">
          <Button variant="link" className="h-auto p-0 text-xs" onClick={onOpenConnections}>All connections</Button>
          {more > 0 && (
            <Button variant="link" className="h-auto p-0 text-xs text-muted-foreground" onClick={onOpenConnections}>
              and {more} more
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

function ToolRow({ connection }: { connection: MyConnection }) {
  const connect = useConnect(connection, "mine")
  const { name, description, status } = connection
  const waiting = isWaiting(connection)

  return (
    <Row
      name={name}
      presetId={connection.presetId}
      detail={waiting && status.state === "expired" ? (
        <ConnectionStatusLine status={status} />
      ) : (
        <span className="truncate text-xs text-muted-foreground">{waiting ? description : readyLabel(connection)}</span>
      )}
      action={waiting ? (
        <ConnectButton connect={connect} />
      ) : (
        <Check aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      )}
      progress={waiting && <ConnectProgress connect={connect} className="pl-10" />}
    />
  )
}

/** A service not added yet, which Connect adds and signs in to. */
function ServiceRow({ preset, setup }: { preset: ConnectorPreset; setup: PresetSetup }) {
  const connect = usePresetConnect(preset, setup)
  return (
    <Row
      name={preset.name}
      presetId={preset.id}
      detail={<span className="truncate text-xs text-muted-foreground">{preset.description}</span>}
      action={<PresetConnectButton connect={connect} />}
      progress={<PresetConnectProgress connect={connect} className="pl-10" />}
    />
  )
}

interface RowProps {
  name: string
  presetId: string | null
  detail: ReactNode
  action: ReactNode
  /** Under the row, where it has room. */
  progress: ReactNode
}

function Row({ name, presetId, detail, action, progress }: RowProps) {
  return (
    <li aria-label={name} className="flex flex-col gap-2 py-2">
      <div className="flex min-h-8 items-center gap-3">
        <ConnectionIcon presetId={presetId} size="sm" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-foreground">{name}</span>
          {detail}
        </div>
        {action}
      </div>
      {progress}
    </li>
  )
}
