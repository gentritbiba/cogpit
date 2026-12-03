import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { AccountsPanel } from "./AccountsPanel"
import { AdminConnections } from "./AdminConnections"
import { useMyConnections } from "./changes"

/** Where everyone connects their accounts. Whoever manages connections also chooses here what there is to connect. */
export function ConnectionsView({ onClose }: { onClose: () => void }) {
  const mine = useMyConnections()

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
          {mine.data?.manage ? <AdminConnections mine={mine} /> : <AccountsPanel mine={mine} />}
        </div>
      </ScrollArea>
    </div>
  )
}
