import { useId, useState } from "react"
import { toast } from "sonner"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { ConnectorPreset, ProviderId, SignInApp } from "../../../../shared/contracts/connections"
import { DialogForm, ScrollingDialog } from "@/components/shared/DialogForm"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { pinActiveDevice } from "@/lib/device"
import { saveSignInApp } from "../api"
import { announceConnectionsChanged } from "../changes"
import { SWITCHED } from "../signIn"
import { PROVIDER_LABEL, providerScopes } from "./labels"
import { GoogleSteps, SlackSteps } from "./SetupSteps"

/** What a sign-in app is set up for: a provider's first, another beside it, or one there already. */
export interface SignInAppSetup {
  provider: ProviderId
  app: SignInApp | null
  /** Beside the provider's first, for accounts the first does not reach. */
  additional: boolean
}

interface SignInAppDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  setup: SignInAppSetup
  /** Every app there is, so a new one gets an id of its own. */
  apps: readonly SignInApp[]
  presets: readonly ConnectorPreset[]
  callbackUrl: string | null
  /** The server's connections are shared among people, as one organisation's whose accounts Google can keep to itself. */
  shared: boolean
  /** After the dialog closed on the app it kept, by id. */
  onSaved?: (appId: string) => void
}

export function SignInAppDialog({ open, onOpenChange, onSaved, ...props }: SignInAppDialogProps) {
  return (
    <ScrollingDialog open={open} onOpenChange={onOpenChange} wide>
      <SignInAppForm
        {...props}
        onSaved={(appId) => {
          onOpenChange(false)
          onSaved?.(appId)
        }}
      />
    </ScrollingDialog>
  )
}

/** A provider's first app takes its name; another is told apart by a number. */
function freeAppId(provider: ProviderId, apps: readonly SignInApp[]): string {
  const taken = new Set(apps.map(({ id }) => id))
  let id: string = provider
  for (let n = 2; taken.has(id); n += 1) id = `${provider}-${n}`
  return id
}

type SignInAppFormProps = Omit<SignInAppDialogProps, "open" | "onOpenChange" | "onSaved"> & { onSaved: (appId: string) => void }

function SignInAppForm({ setup: { provider, app, additional }, apps, presets, callbackUrl, shared, onSaved }: SignInAppFormProps) {
  const id = useId()
  const providerName = PROVIDER_LABEL[provider]
  const [label, setLabel] = useState(app?.label ?? (additional ? "" : providerName))
  const [clientId, setClientId] = useState(app?.clientId ?? "")
  const [clientSecret, setClientSecret] = useState("")
  // Mounted per open: the secret goes only to the machine and account the form was opened on.
  const [pin] = useState(pinActiveDevice)
  const { busy, error, setError, run } = useJsonMutation()

  const named = additional || app !== null
  const incomplete = !label.trim() || !clientId.trim() || (!app?.hasSecret && !clientSecret.trim())

  async function submit() {
    if (!pin.current()) return setError(SWITCHED)
    const appId = app?.id ?? freeAppId(provider, apps)
    const saved = await run(() => saveSignInApp(appId, {
      provider,
      label: label.trim(),
      clientId: clientId.trim(),
      ...(clientSecret.trim() && { clientSecret: clientSecret.trim() }),
    }, pin))
    if (saved === null) return
    toast.success(`${label.trim()} sign-in is ready`)
    announceConnectionsChanged()
    onSaved(appId)
  }

  return (
    <DialogForm
      title={app ? `${app.label} sign-in` : `Set up ${providerName} sign-in`}
      description="You do this once. After that, people only choose their account."
      error={error}
      busy={busy}
      incomplete={incomplete}
      submitLabel="Save"
      onSubmit={submit}
    >
      {provider === "google"
        ? <GoogleSteps callbackUrl={callbackUrl} external={additional || !shared} />
        : <SlackSteps callbackUrl={callbackUrl} scopes={providerScopes(presets, provider)} />}

      <FieldGroup className="gap-4">
        {named && (
          <Field>
            <FieldLabel htmlFor={`${id}-label`}>Name</FieldLabel>
            <Input
              id={`${id}-label`}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Such as the other company's name"
              maxLength={60}
              autoComplete="off"
            />
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor={`${id}-client-id`}>Client ID</FieldLabel>
          <Input
            id={`${id}-client-id`}
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs md:text-xs"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-client-secret`}>Client secret</FieldLabel>
          <Input
            id={`${id}-client-secret`}
            type="password"
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
            placeholder={app?.hasSecret ? "Saved. Leave empty to keep it" : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <FieldDescription>Stored encrypted and never shown again.</FieldDescription>
        </Field>
      </FieldGroup>
    </DialogForm>
  )
}
