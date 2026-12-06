import { Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type { AdminConnectionsResponse, HostAccess, ProviderId } from "../../../../shared/contracts/connections"
import { useConnectionSharing } from "../sharing"
import { START_HASH } from "../startHash"
import type { AddStart } from "./AddConnectionDialog"
import { CallbackUrlWarning } from "./CallbackUrlWarning"
import { ConnectorRow } from "./ConnectorRow"
import { CopyField } from "./CopyField"
import { FirstConnection } from "./FirstConnection"
import { HostAccessPanel } from "./HostAccessPanel"
import { presetOf, providerOf } from "./labels"
import type { SignInAppSetup } from "./SignInAppDialog"
import { SignInAppsPanel } from "./SignInAppsPanel"

interface ManagePanelProps {
  admin: AdminConnectionsResponse
  onAdd: (start: AddStart) => void
  onSetUp: (setup: SignInAppSetup) => void
  onSetUpProvider: (provider: ProviderId) => void
  onHostAccess: (access: HostAccess) => void
}

/** What there is to connect, who may, and how. */
export function ManagePanel({ admin, onAdd, onSetUp, onSetUpProvider, onHostAccess }: ManagePanelProps) {
  const { connectors, presets, apps, hostAccess, callbackUrl, signInService } = admin
  const shared = useConnectionSharing() !== null
  return (
    <div className="flex flex-col gap-4">
      {callbackUrl === null && <CallbackUrlWarning />}
      {connectors.length === 0 ? (
        <FirstConnection presets={presets} onPick={onAdd} onSeeAll={() => onAdd("list")} />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Connections</CardTitle>
            <CardDescription>{shared ? "What people here can connect, and who may use it." : "What agents can use, once you connect it."}</CardDescription>
            <CardAction>
              <Button size="sm" onClick={() => onAdd("list")}>
                <Plus data-icon="inline-start" />
                Add connection
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {connectors.map((connector) => {
                const preset = presetOf(presets, connector.presetId)
                const provider = providerOf(preset)
                return (
                  <ConnectorRow
                    key={connector.id}
                    connector={connector}
                    preset={preset}
                    apps={apps}
                    onSetUp={provider === null ? undefined : () => onSetUpProvider(provider)}
                  />
                )
              })}
            </ul>
          </CardContent>
          {shared && callbackUrl !== null && (
            <CardFooter className="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between">
              <span className="text-xs text-muted-foreground">Send your team this link to connect their accounts.</span>
              <CopyField label="link" value={connectionsLink(callbackUrl)} />
            </CardFooter>
          )}
        </Card>
      )}
      <SignInAppsPanel apps={apps} signInService={signInService} onSetUp={onSetUp} />
      <HostAccessPanel access={hostAccess} onChange={onHostAccess} />
      <p className="px-1 text-xs text-muted-foreground">Sign-ins are encrypted on this {shared ? "server" : "computer"}.</p>
    </div>
  )
}

/** The server's public address, opened at this view. */
function connectionsLink(callbackUrl: string): string {
  return `${new URL(callbackUrl).origin}/${START_HASH}`
}
