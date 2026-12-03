import { useState } from "react"
import { MoreHorizontal, RefreshCw, Unplug } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ConfirmActionDialog } from "@/components/shared/ConfirmActionDialog"
import type { ConnectorKind } from "../../../shared/contracts/connections"
import { disconnect } from "./api"
import { announceConnectionsChanged } from "./changes"
import type { Connect } from "./useConnect"

const CONSEQUENCE: Record<ConnectorKind, string> = {
  personal: "Agents can no longer use your account here. You can connect it again at any time.",
  shared: "Agents can no longer use the team's account until an admin signs in again.",
}

/** What can be done with a connected account. */
export function AccountMenuButton({ connect, kind }: { connect: Connect; kind: ConnectorKind }) {
  const [confirming, setConfirming] = useState(false)
  const { name } = connect.target

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Options for ${name}`} />}>
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <AccountMenuItems connect={connect} onDisconnect={() => setConfirming(true)} />
        </DropdownMenuContent>
      </DropdownMenu>
      <DisconnectDialog connect={connect} kind={kind} open={confirming} onOpenChange={setConfirming} />
    </>
  )
}

export function AccountMenuItems({ connect, onDisconnect }: { connect: Connect; onDisconnect: () => void }) {
  const { target, pending } = connect
  return (
    <DropdownMenuGroup>
      <DropdownMenuItem disabled={pending !== null} onClick={() => void connect.connect()}>
        <RefreshCw />
        {target.auth === "key" ? "Change key" : "Switch account"}
      </DropdownMenuItem>
      <DropdownMenuItem variant="destructive" onClick={onDisconnect}>
        <Unplug />
        Disconnect
      </DropdownMenuItem>
    </DropdownMenuGroup>
  )
}

interface DisconnectDialogProps {
  connect: Connect
  kind: ConnectorKind
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function DisconnectDialog({ connect, kind, open, onOpenChange }: DisconnectDialogProps) {
  const { id, name } = connect.target

  async function confirm(): Promise<string | null> {
    const result = await disconnect(id)
    if (!result.ok) return result.error
    onOpenChange(false)
    toast.success(`${name} disconnected`)
    announceConnectionsChanged()
    return null
  }

  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Disconnect ${name}?`}
      description={CONSEQUENCE[kind]}
      confirmLabel="Disconnect"
      destructive
      onConfirm={confirm}
    />
  )
}
