import type { ReactNode } from "react"
import { Plug } from "lucide-react"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { PanelError, PanelLoading } from "@/components/shared/PanelStatus"
import type { JsonResource } from "@/hooks/useJsonResource"
import type { MyConnection, MyConnectionsResponse } from "../../../shared/contracts/connections"
import { AccountTile } from "./AccountTile"
import { ConnectionsProblem } from "./ConnectionsProblem"
import { signsInTo } from "./model"
import { useConnectionSharing } from "./sharing"

interface AccountsPanelProps {
  mine: JsonResource<MyConnectionsResponse>
  /** Set for whoever manages connections, who signs in to shared accounts and finishes setups. */
  manage?: { onFinishSetup: () => void; empty: ReactNode }
  /** Services to connect besides those, where the caller adds them by connecting. */
  more?: ReactNode
}

/** The accounts the caller connects, and the shared ones. */
export function AccountsPanel({ mine, manage, more }: AccountsPanelProps) {
  const sharing = useConnectionSharing()
  if (!mine.data) {
    if (mine.error) return <ConnectionsProblem title="Connections could not load" resource={mine} />
    return <PanelLoading label="Loading connections…" />
  }

  const { connections } = mine.data
  if (connections.length === 0) return more ?? manage?.empty ?? <NothingYet />

  const tile = (connection: MyConnection) => (
    <AccountTile
      key={connection.id}
      connection={connection}
      canSignIn={signsInTo(connection, manage !== undefined)}
      onFinishSetup={manage?.onFinishSetup}
    />
  )
  return (
    <div className="flex flex-col gap-8">
      {mine.error && <PanelError title="Connections could not refresh" message={mine.error} onRetry={mine.refresh} />}
      <AccountsSection
        title="Your accounts"
        description={sharing ? "Only you use these. Nobody else on the team can." : "Agents sign in to these as you."}
      >
        {connections.filter(({ kind }) => kind === "personal").map(tile)}
      </AccountsSection>
      <AccountsSection title="Shared with the team" description="One account for everyone who may use it.">
        {connections.filter(({ kind }) => kind === "shared").map(tile)}
      </AccountsSection>
      {more}
    </div>
  )
}

interface AccountsSectionProps {
  title: string
  description: string
  children: ReactNode[]
}

function AccountsSection({ title, description, children }: AccountsSectionProps) {
  if (children.length === 0) return null
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <ul className="grid gap-3 md:grid-cols-2">{children}</ul>
    </section>
  )
}

/** Only someone who does not manage connections waits for them. */
function NothingYet() {
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Plug /></EmptyMedia>
        <EmptyTitle>Nothing to connect yet</EmptyTitle>
        <EmptyDescription>An admin adds connections here.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
