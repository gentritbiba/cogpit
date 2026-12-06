import { useId, useState } from "react"
import { Info } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { AdminConnector, ConnectorAudience, ConnectorKind, ConnectorPreset, SignInApp, SignInServiceSetting } from "../../../../shared/contracts/connections"
import { DialogForm } from "@/components/shared/DialogForm"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { pinActiveDevice } from "@/lib/device"
import { createConnector, saveKey } from "../api"
import { announceConnectionsChanged } from "../changes"
import { KeyHelp } from "../KeyDialog"
import { hasAudience } from "../model"
import { useConnectionSharing } from "../sharing"
import { SWITCHED } from "../signIn"
import { CUSTOM_AUTH, CustomFields, isServiceAddress, type CustomAddress } from "./CustomFields"
import { needsSignInApp, PROVIDER_LABEL, providerOf } from "./labels"
import { ServicesField } from "./ServicesField"
import { SignInAppField } from "./SignInAppField"
import { ToolsField } from "./ToolsField"

interface NewConnectorFormProps {
  /** Null for a custom address. */
  preset: ConnectorPreset | null
  apps: readonly SignInApp[]
  signInService: SignInServiceSetting | undefined
  onBack: () => void
  onCreated: (connector: AdminConnector) => void
}

export function NewConnectorForm({ preset, apps, signInService, onBack, onCreated }: NewConnectorFormProps) {
  const id = useId()
  const sharing = useConnectionSharing()
  const provider = providerOf(preset)
  const providerApps = apps.filter((app) => app.provider !== null && app.provider === provider)
  const [name, setName] = useState(preset?.name ?? "")
  // Where nobody shares connections, each one is the owner's own, whatever the preset suggests.
  const [kind, setKind] = useState<ConnectorKind>(sharing ? preset?.kind ?? "personal" : "personal")
  const [audience, setAudience] = useState<ConnectorAudience>({ everyone: true })
  const [tools, setTools] = useState(preset?.tools ?? { mode: "all" as const })
  const [services, setServices] = useState(() =>
    (preset?.services ?? []).filter((service) => service.default).map(({ slug }) => slug))
  const [custom, setCustom] = useState<CustomAddress>({ url: "", auth: CUSTOM_AUTH })
  const [appId, setAppId] = useState<string | null>(providerApps[0]?.id ?? null)
  const [key, setKey] = useState("")
  // The connection, and any key with it, go only to the machine and account the form was opened on.
  const [pin] = useState(pinActiveDevice)
  const { busy, error, setError, run } = useJsonMutation()

  const multiService = preset !== null && preset.services.length > 1
  const auth = preset?.auth ?? custom.auth
  const takesKey = kind === "shared" && auth.type === "key"
  const incomplete = !name.trim()
    || !hasAudience(audience)
    || (multiService && services.length === 0)
    || (preset === null && !isServiceAddress(custom.url))

  async function submit() {
    if (!pin.current()) return setError(SWITCHED)
    const created = await run(() => createConnector({
      presetId: preset?.id ?? null,
      name: name.trim(),
      kind,
      audience,
      tools,
      ...(multiService && { services }),
      ...(preset === null && { url: custom.url.trim(), auth: custom.auth }),
      ...(provider !== null && { appId }),
    }, pin))
    if (!created) return
    // The connection is there whether or not its key works, and the next step asks for another.
    if (takesKey && key.trim()) {
      const saved = pin.current() ? await saveKey(created.id, key.trim(), pin) : { ok: false as const, error: SWITCHED }
      if (!saved.ok) toast.error(saved.error)
    }
    announceConnectionsChanged()
    onCreated(created)
  }

  return (
    <DialogForm
      title={preset ? `Add ${preset.name}` : "Add a custom address"}
      description={preset?.description ?? "Any service with an MCP server URL."}
      error={error}
      busy={busy}
      incomplete={incomplete}
      submitLabel="Add connection"
      onSubmit={submit}
      onBack={onBack}
    >
      <FieldGroup>
        {preset === null && <CustomFields value={custom} onChange={setCustom} />}
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="What people see"
            autoComplete="off"
          />
        </Field>
        {sharing && (
          <sharing.AudienceField
            audience={audience}
            onAudienceChange={setAudience}
            kind={{ value: kind, onChange: setKind }}
          />
        )}
        <ToolsField
          value={tools}
          onChange={setTools}
          recommended={preset?.tools.mode === "only" ? preset.tools : undefined}
        />
        {multiService && <ServicesField services={preset.services} selected={services} onChange={setServices} />}
        {provider !== null && (
          <SignInAppField provider={provider} apps={providerApps} value={appId} onChange={setAppId} />
        )}
        {takesKey && (
          <Field>
            <FieldLabel htmlFor={`${id}-key`}>API key</FieldLabel>
            <Input
              id={`${id}-key`}
              type="password"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder="You can also add it later"
              autoComplete="off"
              spellCheck={false}
            />
            {preset?.auth.type === "key"
              ? <KeyHelp help={{ text: preset.auth.help, url: preset.auth.helpUrl }} />
              : <FieldDescription>Stored encrypted and never shown again.</FieldDescription>}
          </Field>
        )}
      </FieldGroup>

      {provider !== null && needsSignInApp(provider, apps, signInService) && (
        <Alert role="note">
          <Info />
          <AlertDescription>
            {PROVIDER_LABEL[provider]} needs a one-time setup before anyone can sign in. You do that next.
          </AlertDescription>
        </Alert>
      )}
    </DialogForm>
  )
}
