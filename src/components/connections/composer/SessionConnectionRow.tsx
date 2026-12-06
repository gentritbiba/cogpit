import { Switch } from "@/components/ui/switch"
import type { SessionConnection } from "../../../../shared/contracts/connections"
import { ConnectButton, ConnectProgress } from "../ConnectControls"
import { ConnectionIcon } from "../ConnectionIcon"
import { ConnectionStatusLine } from "../ConnectionStatusLine"
import { needsSignIn } from "../model"
import { useConnect } from "../useConnect"

interface SessionConnectionRowProps {
  connection: SessionConnection
  /** The caller signs in to it: their own account, or a shared one as someone who manages connections. */
  canSignIn: boolean
  /** The caller manages connections, so a setup left to finish is theirs. */
  manages: boolean
  /** Absent where this session's connections cannot be switched. */
  onSwitch?: (on: boolean) => void
}

export function SessionConnectionRow({ connection, canSignIn, manages, onSwitch }: SessionConnectionRowProps) {
  const connect = useConnect(connection, "mine")
  const { name, status, ready, on } = connection
  const signedIn = !needsSignIn(connection) || status.state === "connected"

  return (
    <li aria-label={name} className="flex flex-col gap-2 rounded-lg px-2 py-2">
      <div className="flex min-h-7 items-center gap-2.5">
        <ConnectionIcon presetId={connection.presetId} size="sm" muted={!on} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{name}</span>
          <RowStatus connection={connection} canSignIn={canSignIn} manages={manages} />
        </div>
        {ready && !signedIn && canSignIn && <ConnectButton connect={connect} size="xs" />}
        {signedIn && onSwitch && (
          <Switch size="sm" checked={on} onCheckedChange={onSwitch} aria-label={`Use ${name} in this session`} />
        )}
      </div>
      {ready && canSignIn && <ConnectProgress connect={connect} className="pl-9.5" />}
    </li>
  )
}

function RowStatus({ connection, canSignIn, manages }: Pick<SessionConnectionRowProps, "connection" | "canSignIn" | "manages">) {
  if (!connection.ready) {
    return <p className="text-xs text-muted-foreground">{manages ? "Setup is not finished" : "Waiting for an admin to finish setup"}</p>
  }
  if (!needsSignIn(connection)) return null
  return (
    <ConnectionStatusLine
      status={connection.status}
      disconnected={canSignIn ? "Not connected" : "An admin has to connect it"}
    />
  )
}
