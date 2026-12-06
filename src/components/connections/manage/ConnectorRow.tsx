import { useState } from "react"
import { MoreHorizontal, Pencil, Trash2, TriangleAlert } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { FieldError } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { ConfirmActionDialog } from "@/components/shared/ConfirmActionDialog"
import type { AdminConnector, ConnectorPreset, SignInApp } from "../../../../shared/contracts/connections"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { AccountMenuItems, DisconnectDialog } from "../AccountMenuButton"
import { removeConnector, updateConnector } from "../api"
import { announceConnectionsChanged } from "../changes"
import { ConnectButton, ConnectProgress } from "../ConnectControls"
import { ConnectionIcon } from "../ConnectionIcon"
import { ConnectionStatusLine } from "../ConnectionStatusLine"
import { useConnectionSharing } from "../sharing"
import { useConnect, type Connect } from "../useConnect"
import { EditConnectorDialog } from "./EditConnectorDialog"
import { KIND_LABEL, toolsLabel } from "./labels"
import { presetKeyHelp, sharedTarget } from "./sharedTarget"

interface ConnectorRowProps {
  connector: AdminConnector
  preset: ConnectorPreset | null
  apps: readonly SignInApp[]
  /** The way to the sign-in app it waits for; absent when that is not what is missing. */
  onSetUp?: () => void
}

type Panel = "edit" | "remove" | "disconnect"

export function ConnectorRow({ connector, preset, apps, onSetUp }: ConnectorRowProps) {
  const sharing = useConnectionSharing()
  const [panel, setPanel] = useState<Panel | null>(null)
  const connect = useConnect(sharedTarget(connector, presetKeyHelp(preset)), "admin")
  const panelProps = (name: Panel) => ({
    open: panel === name,
    onOpenChange: (open: boolean) => setPanel(open ? name : null),
  })
  const signsInHere = connector.shared !== null && connector.auth.type !== "none" && connector.setupProblem === null

  return (
    <li aria-label={connector.name} className="flex flex-col gap-2.5 py-3.5 first:pt-0 last:pb-0">
      <div className="flex items-start gap-3">
        <ConnectionIcon presetId={connector.presetId} muted={!connector.enabled} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn("truncate text-sm font-medium", connector.enabled ? "text-foreground" : "text-muted-foreground")}>
              {connector.name}
            </span>
            {sharing && <Badge variant={connector.kind === "shared" ? "secondary" : "outline"}>{KIND_LABEL[connector.kind]}</Badge>}
          </span>
          <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {sharing
              ? <sharing.People connector={connector}><span>{toolsLabel(connector.tools)}</span></sharing.People>
              : <span>{toolsLabel(connector.tools)}</span>}
          </span>
          {connector.shared && connector.auth.type !== "none" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <ConnectionStatusLine status={connector.shared} disconnected="Nobody has signed in yet" />
              {signsInHere && connector.shared.state !== "connected" && <ConnectButton connect={connect} size="xs" />}
            </div>
          )}
        </div>
        <EnableSwitch connector={connector} />
        <RowMenu name={connector.name} connect={signsInHere && connector.shared?.state === "connected" ? connect : null} onOpen={setPanel} />
      </div>

      {connector.setupProblem && <SetupProblem problem={connector.setupProblem} onSetUp={onSetUp} />}
      {signsInHere && <ConnectProgress connect={connect} className="sm:pl-12" />}

      <EditConnectorDialog connector={connector} preset={preset} apps={apps} {...panelProps("edit")} />
      <RemoveDialog connector={connector} {...panelProps("remove")} />
      <DisconnectDialog connect={connect} kind="shared" {...panelProps("disconnect")} />
    </li>
  )
}

function SetupProblem({ problem, onSetUp }: { problem: string; onSetUp?: () => void }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-xs text-warning sm:ml-12">
      <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 basis-40">{problem}</span>
      {onSetUp && <Button variant="outline" size="xs" className="text-foreground" onClick={onSetUp}>Set up</Button>}
    </p>
  )
}

function EnableSwitch({ connector }: { connector: AdminConnector }) {
  const { busy, error, run } = useJsonMutation()

  async function change(enabled: boolean) {
    if (await run(() => updateConnector(connector.id, { enabled }))) announceConnectionsChanged()
  }

  return (
    <span className="flex h-7 flex-col items-end justify-center">
      <Switch
        size="sm"
        checked={busy ? !connector.enabled : connector.enabled}
        disabled={busy}
        onCheckedChange={(checked) => void change(checked)}
        aria-label={`${connector.name} is on`}
      />
      {error && <FieldError className="text-xs">{error}</FieldError>}
    </span>
  )
}

interface RowMenuProps {
  name: string
  /** The shared login, while there is one to change. */
  connect: Connect | null
  onOpen: (panel: Panel) => void
}

function RowMenu({ name, connect, onOpen }: RowMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Options for ${name}`} />}>
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={() => onOpen("edit")}>
            <Pencil />
            Edit
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {connect && (
          <>
            <DropdownMenuSeparator />
            <AccountMenuItems connect={connect} onDisconnect={() => onOpen("disconnect")} />
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem variant="destructive" onClick={() => onOpen("remove")}>
            <Trash2 />
            Remove
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface RemoveDialogProps {
  connector: AdminConnector
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** What removing ends: one person's sign-in where nobody shares connections, else everyone's or the shared one. */
function removing(connector: AdminConnector, shared: boolean): string {
  if (connector.kind === "shared") return "Ends the team's sign-in, and agents can no longer use it. Turn it off instead to keep the sign-in."
  return shared
    ? "Ends everyone's sign-in, and agents can no longer use it. Turn it off instead to keep the sign-ins."
    : "Ends your sign-in, and agents can no longer use it. Turn it off instead to keep the sign-in."
}

function RemoveDialog({ connector, open, onOpenChange }: RemoveDialogProps) {
  const sharing = useConnectionSharing()
  async function confirm(): Promise<string | null> {
    const result = await removeConnector(connector.id)
    if (!result.ok) return result.error
    onOpenChange(false)
    toast.success(`${connector.name} removed`)
    announceConnectionsChanged()
    return null
  }

  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Remove ${connector.name}?`}
      description={removing(connector, sharing !== null)}
      confirmLabel="Remove"
      destructive
      onConfirm={confirm}
    />
  )
}
