import { Button } from "@/components/ui/button"
import type { MyConnection } from "../../../shared/contracts/connections"
import { AccountMenuButton } from "./AccountMenuButton"
import { ConnectButton, ConnectProgress } from "./ConnectControls"
import { ConnectionIcon } from "./ConnectionIcon"
import { ConnectionStatusLine } from "./ConnectionStatusLine"
import { needsSignIn } from "./model"
import { useConnect } from "./useConnect"

/** What a tile says while nobody is signed in to it. */
function signedOut(kind: MyConnection["kind"], canSignIn: boolean): string | undefined {
  if (kind === "personal") return undefined
  return canSignIn ? "Not connected yet. Sign in once for everyone." : "Not connected yet. An admin signs in once for everyone."
}

interface AccountTileProps {
  connection: MyConnection
  /** The caller signs in to it: their own account, or a shared one as an admin. */
  canSignIn: boolean
  /** An admin's way to the setup a connection still needs. */
  onFinishSetup?: () => void
}

export function AccountTile({ connection, canSignIn, onFinishSetup }: AccountTileProps) {
  const connect = useConnect(connection, "mine")
  const { status, ready, services } = connection
  const signsIn = needsSignIn(connection)
  const usable = ready && signsIn && canSignIn

  return (
    <li aria-label={connection.name} className="flex flex-col gap-3 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
      <div className="flex items-start gap-3">
        <ConnectionIcon presetId={connection.presetId} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-foreground">{connection.name}</span>
          <span className="line-clamp-2 text-xs/relaxed text-muted-foreground">{connection.description}</span>
          {services.length > 1 && (
            <span className="text-xs text-muted-foreground/80">{services.map(({ label }) => label).join(" · ")}</span>
          )}
          {!ready ? (
            <NotReady onFinishSetup={onFinishSetup} />
          ) : signsIn ? (
            <ConnectionStatusLine
              className="mt-1.5"
              status={status}
              disconnected={signedOut(connection.kind, canSignIn)}
            />
          ) : (
            <p className="mt-1.5 text-xs text-muted-foreground">Ready to use. No sign-in needed.</p>
          )}
        </div>
        {usable && (status.state === "connected"
          ? <AccountMenuButton connect={connect} kind={connection.kind} />
          : <ConnectButton connect={connect} />)}
      </div>
      {usable && <ConnectProgress connect={connect} className="pl-12" />}
    </li>
  )
}

function NotReady({ onFinishSetup }: { onFinishSetup?: () => void }) {
  if (!onFinishSetup) return <p className="mt-1.5 text-xs text-muted-foreground">Waiting for an admin to finish setup</p>
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      Setup is not finished.
      <Button variant="link" className="h-auto p-0 text-xs" onClick={onFinishSetup}>Finish setup</Button>
    </p>
  )
}
