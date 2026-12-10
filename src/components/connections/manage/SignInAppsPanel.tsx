import { useState } from "react"
import { CircleCheck, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmActionDialog } from "@/components/shared/ConfirmActionDialog"
import { serviceSignsInWith, type ProviderId, type SignInApp, type SignInServiceSetting } from "../../../../shared/contracts/connections"
import { removeSignInApp } from "../api"
import { announceConnectionsChanged } from "../changes"
import { ConnectionIcon } from "../ConnectionIcon"
import { PROVIDER_LABEL } from "./labels"
import type { SignInAppSetup } from "./SignInAppDialog"
import { SignInServiceField } from "./SignInServiceField"

const PROVIDERS: readonly ProviderId[] = ["google", "slack"]

interface SignInAppsPanelProps {
  apps: readonly SignInApp[]
  /** Absent from a server that predates the sign-in service. */
  signInService: SignInServiceSetting | undefined
  onSetUp: (setup: SignInAppSetup) => void
}

/** The one-time registrations Google and Slack ask for without the sign-in service; other services need none. */
export function SignInAppsPanel({ apps, signInService, onSetUp }: SignInAppsPanelProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sign-in apps</CardTitle>
        <CardDescription>{panelDescription(signInService)}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {signInService && <SignInServiceField key={signInService.url} setting={signInService} />}
        <ul className="divide-y">
          {PROVIDERS.map((provider) => (
            <ProviderRow
              key={provider}
              provider={provider}
              apps={apps.filter((app) => app.provider === provider)}
              signInService={signInService}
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

function panelDescription(signInService: SignInServiceSetting | undefined): string {
  if (!signInService) return "Google and Slack ask for a one-time setup before anyone can sign in. Other services need none."
  if (!serviceSignsInWith(signInService, "slack")) {
    return "Google works through Cogpit's sign-in service, or an app of your own. Slack asks for a one-time setup. Other services need none."
  }
  return "Google and Slack work through Cogpit's sign-in service, or an app of your own. Other services need none."
}

function ProviderRow({ provider, apps, signInService, onSetUp }: ProviderRowProps) {
  const name = PROVIDER_LABEL[provider]
  const served = serviceSignsInWith(signInService, provider) ? signInService : undefined
  if (served && apps.length === 0) {
    return (
      <li aria-label={`${name} sign-in`} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
        <AppLine
          provider={provider}
          title={name}
          note={served.url === null ? "Not set up: the sign-in service's address is wrong" : "Signs in through the sign-in service"}
          ready={served.url !== null}
        />
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:ml-12"
          onClick={() => onSetUp({ provider, app: null, additional: false })}
        >
          Use your own {name} app
        </Button>
      </li>
    )
  }
  return (
    <li aria-label={`${name} sign-in`} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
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
          note={app.hasSecret ? (served ? "Your own app, used instead of the sign-in service" : "Set up") : "The client secret is missing"}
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
  children?: React.ReactNode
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
