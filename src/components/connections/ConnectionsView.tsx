import { Plug, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { PanelLoading } from "@/components/shared/PanelStatus"
import { AccountsPanel } from "./AccountsPanel"
import { AdminConnections } from "./AdminConnections"
import { useMyConnections } from "./changes"
import { useConnectionsApi } from "./connectionsApi"

/** Where everyone connects their accounts. Whoever manages connections also chooses here what there is to connect. */
export function ConnectionsView({ onClose }: { onClose: () => void }) {
  const supported = useConnectionsApi()

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-12 shrink-0 items-center gap-3 border-b px-4 py-2">
        <h2 className="truncate text-sm font-semibold">Connections</h2>
        <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Close Connections" onClick={onClose}>
          <X />
        </Button>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 p-4 pb-12 sm:pt-6">
          <p className="text-sm text-muted-foreground">
            Connect your accounts once. Agents use them only when you ask.
          </p>
          {supported === null ? <PanelLoading label="Loading connections…" /> : supported ? <Connections /> : <OlderMachine />}
        </div>
      </ScrollArea>
    </div>
  )
}

/** Mounted only for a machine that serves Connections, so nothing asks one that does not. */
function Connections() {
  const mine = useMyConnections()
  return mine.data?.manage ? <AdminConnections mine={mine} /> : <AccountsPanel mine={mine} />
}

/** A machine reached through the hub that predates Connections in Cogpit. */
function OlderMachine() {
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Plug /></EmptyMedia>
        <EmptyTitle>This machine runs an older Cogpit</EmptyTitle>
        <EmptyDescription>Update Cogpit on it to manage its connections from here.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
