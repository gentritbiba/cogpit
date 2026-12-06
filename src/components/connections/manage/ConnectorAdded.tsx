import { CircleCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { AdminConnector, MyConnection } from "../../../../shared/contracts/connections"
import { ConnectButton, ConnectProgress } from "../ConnectControls"
import { ConnectionStatusLine } from "../ConnectionStatusLine"
import { useConnectionSharing } from "../sharing"
import { useConnect, type ConnectTarget } from "../useConnect"
import type { SignInSource } from "../signIn"
import { sharedTarget } from "./sharedTarget"

interface ConnectorAddedProps {
  connector: AdminConnector
  keyHelp: MyConnection["keyHelp"]
  /** The caller's own connection, once listed; null for one they may not use. */
  own: MyConnection | null
  /** The way to the sign-in app it waits for; absent when that is not what is missing. */
  setUp?: { label: string; onOpen: () => void }
  onDone: () => void
}

/** A connection was added: what is left before people can use it. */
export function ConnectorAdded({ connector, keyHelp, own, setUp, onDone }: ConnectorAddedProps) {
  const shared = useConnectionSharing() !== null
  const ready = connector.setupProblem === null
  const signsIn = ready && connector.auth.type !== "none"
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <CircleCheck aria-hidden="true" className="size-5 text-success" />
          {connector.name} is added
        </DialogTitle>
        <DialogDescription>{ready ? nextStep(connector, shared) : `One step left. ${connector.setupProblem}`}</DialogDescription>
      </DialogHeader>
      {signsIn && connector.shared && <SignInNow target={sharedTarget(connector, keyHelp)} source="admin" />}
      {signsIn && connector.kind === "personal" && own && <SignInNow target={own} source="mine" label={shared ? "Yours" : undefined} />}
      <DialogFooter>
        {!ready && setUp ? (
          <>
            <Button variant="outline" onClick={onDone}>Later</Button>
            <Button onClick={setUp.onOpen}>{setUp.label}</Button>
          </>
        ) : (
          <Button variant="outline" onClick={onDone}>Done</Button>
        )}
      </DialogFooter>
    </>
  )
}

/** `sharing`: people other than the caller connect it too. */
function nextStep({ auth, kind, shared }: AdminConnector, sharing: boolean): string {
  if (auth.type === "none") return "Agents can use it right away."
  if (kind === "personal") return sharing ? "People can connect their own account now, under Connections." : "Connect your account, and agents can use it."
  return shared?.state === "connected"
    ? "The team's account is connected, so people can use it right away."
    : "Sign in now with the account the team should use."
}

interface SignInNowProps {
  target: ConnectTarget
  source: SignInSource
  label?: string
}

function SignInNow({ target, source, label }: SignInNowProps) {
  const connect = useConnect(target, source)
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex min-h-8 items-center gap-3">
        {label && <span className="text-sm font-medium">{label}</span>}
        <ConnectionStatusLine status={target.status} disconnected="Not connected" className="flex-1" />
        {target.status.state !== "connected" && <ConnectButton connect={connect} />}
      </div>
      <ConnectProgress connect={connect} />
    </div>
  )
}
