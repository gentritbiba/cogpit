import { useState } from "react"
import { CircleCheck, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmActionDialog } from "@/components/shared/ConfirmActionDialog"
import type { ProviderId, SignInApp } from "../../../../shared/contracts/connections"
import { removeSignInApp } from "../api"
import { announceConnectionsChanged } from "../changes"
import { ConnectionIcon } from "../ConnectionIcon"
import { PROVIDER_LABEL } from "./labels"
import type { SignInAppSetup } from "./SignInAppDialog"

const PROVIDERS: readonly ProviderId[] = ["google", "slack"]

interface SignInAppsPanelProps {
  apps: readonly SignInApp[]
  onSetUp: (setup: SignInAppSetup) => void
}

/** The one-time registrations Google and Slack ask for; other services need none. */
export function SignInAppsPanel({ apps, onSetUp }: SignInAppsPanelProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sign-in apps</CardTitle>
        <CardDescription>
          Google and Slack ask for a one-time setup before anyone can sign in. Other services need none.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {PROVIDERS.map((provider) => (
            <ProviderRow
              key={provider}
              provider={provider}
              apps={apps.filter((app) => app.provider === provider)}
              onSetUp={onSetUp}
            />
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

interface ProviderRowProps extends SignInAppsPanelProps {
  provider: ProviderId
}

function ProviderRow({ provider, apps, onSetUp }: ProviderRowProps) {
  const name = PROVIDER_LABEL[provider]
  return (
    <li className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
      {apps.length === 0 ? (
        <AppLine provider={provider} title={name} note="Not set up">
          <Button size="sm" aria-label={`Set up ${name}`} onClick={() => onSetUp({ provider, app: null, additional: false })}>
            Set up
          </Button>
        </AppLine>
      ) : apps.map((app, index) => (
        <AppLine
          key={app.id}
          provider={provider}
          title={app.label}
          ready={app.hasSecret}
          note={app.hasSecret ? "Set up" : "The client secret is missing"}
        >
          <Button
            variant="outline"
            size="sm"
            aria-label={`Edit ${app.label}`}
            onClick={() => onSetUp({ provider, app, additional: index > 0 })}
          >
            Edit
          </Button>
          <RemoveApp app={app} />
        </AppLine>
      ))}
      {provider === "google" && apps.length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="h-auto min-h-8 self-start py-1 text-left whitespace-normal text-muted-foreground"
          onClick={() => onSetUp({ provider, app: null, additional: true })}
        >
          <Plus data-icon="inline-start" />
          Another Google account outside your company
        </Button>
      )}
    </li>
  )
}

interface AppLineProps {
  provider: ProviderId
  title: string
  note: string
  ready?: boolean
  children: React.ReactNode
}

function AppLine({ provider, title, note, ready = false, children }: AppLineProps) {
  return (
    <div className="flex items-center gap-3">
      <ConnectionIcon presetId={provider} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium text-foreground">{title}</span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {ready && <CircleCheck aria-hidden="true" className="size-3.5 text-success" />}
          {note}
        </span>
      </div>
      {children}
    </div>
  )
}

function RemoveApp({ app }: { app: SignInApp }) {
  const [confirming, setConfirming] = useState(false)

  async function confirm(): Promise<string | null> {
    const result = await removeSignInApp(app.id)
    if (!result.ok) return result.error
    setConfirming(false)
    toast.success(`${app.label} sign-in removed`)
    announceConnectionsChanged()
    return null
  }

  return (
    <ConfirmActionDialog
      open={confirming}
      onOpenChange={setConfirming}
      trigger={<Button variant="ghost" size="icon-sm" aria-label={`Remove ${app.label}`}><Trash2 /></Button>}
      title={`Remove ${app.label} sign-in?`}
      description="Its client ID and secret are deleted from this server."
      confirmLabel="Remove"
      destructive
      onConfirm={confirm}
    />
  )
}
