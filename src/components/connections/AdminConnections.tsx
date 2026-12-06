import { useState, type ReactNode } from "react"
import { Plug } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { PanelLoading } from "@/components/shared/PanelStatus"
import type { JsonResource } from "@/hooks/useJsonResource"
import type { AdminConnectionsResponse, MyConnectionsResponse, ProviderId } from "../../../shared/contracts/connections"
import { AccountsPanel } from "./AccountsPanel"
import { ADMIN_CONNECTIONS_PATH } from "./api"
import { useConnectionsResource } from "./changes"
import { ConnectionsProblem } from "./ConnectionsProblem"
import { addsDirectly } from "./model"
import { ServicesToConnect } from "./ServicesToConnect"
import { AddConnectionDialog, type AddStart } from "./manage/AddConnectionDialog"
import { FirstConnection } from "./manage/FirstConnection"
import { ManagePanel } from "./manage/ManagePanel"
import { SignInAppDialog, type SignInAppSetup } from "./manage/SignInAppDialog"

type Tab = "accounts" | "manage"

/** The caller's own accounts, with what whoever manages connections chooses behind a second tab. */
export function AdminConnections({ mine }: { mine: JsonResource<MyConnectionsResponse> }) {
  const admin = useConnectionsResource<AdminConnectionsResponse>(ADMIN_CONNECTIONS_PATH)
  const [tab, setTab] = useState<Tab>("accounts")
  const [adding, setAdding] = useState<{ open: boolean; start: AddStart }>({ open: false, start: "list" })
  const [setup, setSetup] = useState<{ open: boolean; of: SignInAppSetup }>({
    open: false,
    of: { provider: "google", app: null, additional: false },
  })

  // Where every connection is the caller's own, Accounts offers the services not added yet too.
  const direct = mine.data !== null && addsDirectly(mine.data)
  // Unknown counts as not shared: Google's advice for that suits every kind of account.
  const shared = mine.data?.shared ?? false
  const add = (start: AddStart) => setAdding({ open: true, start })
  const setUp = (of: SignInAppSetup) => setSetup({ open: true, of })
  const setUpProvider = (provider: ProviderId) => setUp({
    provider,
    app: admin.data?.apps.find((app) => app.provider === provider) ?? null,
    additional: false,
  })

  return (
    <>
      <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)} className="gap-5">
        <TabsList>
          <TabsTrigger value="accounts" className="px-3">Accounts</TabsTrigger>
          <TabsTrigger value="manage" className="px-3">Manage</TabsTrigger>
        </TabsList>
        <TabsContent value="accounts">
          <AccountsPanel
            mine={mine}
            more={direct ? (
              <AdminStatus admin={admin}>
                {(data) => <ServicesToConnect setup={{ ...data, shared }} connections={mine.data?.connections ?? []} />}
              </AdminStatus>
            ) : undefined}
            manage={{
              onFinishSetup: () => setTab("manage"),
              empty: (
                <AdminStatus admin={admin}>
                  {({ connectors, presets }) => connectors.length === 0
                    ? <FirstConnection presets={presets} onPick={add} onSeeAll={() => add("list")} />
                    : <NothingForYou onManage={() => setTab("manage")} />}
                </AdminStatus>
              ),
            }}
          />
        </TabsContent>
        <TabsContent value="manage">
          <AdminStatus admin={admin}>
            {(data) => (
              <ManagePanel
                admin={data}
                onAdd={add}
                onSetUp={setUp}
                onSetUpProvider={setUpProvider}
                onHostAccess={(hostAccess) => admin.replace((current) => ({ ...current, hostAccess }))}
              />
            )}
          </AdminStatus>
        </TabsContent>
      </Tabs>
      {admin.data && (
        <>
          <AddConnectionDialog
            open={adding.open}
            start={adding.start}
            admin={admin.data}
            mine={mine.data?.connections ?? []}
            onSetUpApp={setUpProvider}
            onClose={() => setAdding((current) => ({ ...current, open: false }))}
          />
          <SignInAppDialog
            open={setup.open}
            onOpenChange={(open) => setSetup((current) => ({ ...current, open }))}
            setup={setup.of}
            apps={admin.data.apps}
            presets={admin.data.presets}
            callbackUrl={admin.data.callbackUrl}
            shared={shared}
          />
        </>
      )}
    </>
  )
}

interface AdminStatusProps {
  admin: JsonResource<AdminConnectionsResponse>
  children: (data: AdminConnectionsResponse) => ReactNode
}

function AdminStatus({ admin, children }: AdminStatusProps) {
  return (
    <div className="flex flex-col gap-4">
      <ConnectionsProblem title="Connection settings could not load" resource={admin} />
      {admin.data ? children(admin.data) : admin.loading && <PanelLoading label="Loading connections…" />}
    </div>
  )
}

/** There are connections, but none the caller may use. */
function NothingForYou({ onManage }: { onManage: () => void }) {
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Plug /></EmptyMedia>
        <EmptyTitle>Nothing for you to connect</EmptyTitle>
        <EmptyDescription>Every connection is off, or only for other people.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" onClick={onManage}>Manage connections</Button>
      </EmptyContent>
    </Empty>
  )
}
