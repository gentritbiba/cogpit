import { useId, useState } from "react"
import { toast } from "sonner"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { AdminConnector, ConnectorPreset, SignInApp } from "../../../../shared/contracts/connections"
import { DialogForm, ScrollingDialog } from "@/components/shared/DialogForm"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { updateConnector } from "../api"
import { announceConnectionsChanged } from "../changes"
import { hasAudience } from "../model"
import { useConnectionSharing } from "../sharing"
import { providerOf } from "./labels"
import { ServicesField } from "./ServicesField"
import { SignInAppField } from "./SignInAppField"
import { ToolsField } from "./ToolsField"

const KIND_NOTE = {
  personal: "Everyone signs in with their own account.",
  shared: "An admin signs in once for everyone.",
} as const

interface EditConnectorDialogProps {
  connector: AdminConnector
  preset: ConnectorPreset | null
  apps: readonly SignInApp[]
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function EditConnectorDialog({ open, onOpenChange, ...props }: EditConnectorDialogProps) {
  return (
    <ScrollingDialog open={open} onOpenChange={onOpenChange} wide>
      <EditConnectorForm {...props} onSaved={() => onOpenChange(false)} />
    </ScrollingDialog>
  )
}

interface EditConnectorFormProps extends Omit<EditConnectorDialogProps, "open" | "onOpenChange"> {
  onSaved: () => void
}

function EditConnectorForm({ connector, preset, apps, onSaved }: EditConnectorFormProps) {
  const id = useId()
  const sharing = useConnectionSharing()
  const provider = providerOf(preset)
  const providerApps = apps.filter((app) => app.provider !== null && app.provider === provider)
  const savedAppId = connector.auth.type === "oauth" ? connector.auth.appId : null
  const savedServices = connector.services.map(({ slug }) => slug)
  const [name, setName] = useState(connector.name)
  const [description, setDescription] = useState(connector.description)
  const [audience, setAudience] = useState(connector.audience)
  const [tools, setTools] = useState(connector.tools)
  const [services, setServices] = useState(savedServices)
  const [appId, setAppId] = useState(savedAppId)
  const { busy, error, run } = useJsonMutation()

  const multiService = preset !== null && preset.services.length > 1
  const addsService = services.some((slug) => !savedServices.includes(slug))
  const incomplete = !name.trim()
    || !hasAudience(audience)
    || (multiService && services.length === 0)
    || (tools.mode === "only" && tools.tools.length === 0)

  async function submit() {
    const saved = await run(() => updateConnector(connector.id, {
      name: name.trim(),
      description: description.trim(),
      audience,
      tools,
      ...(multiService && { services }),
      ...(appId !== savedAppId && { appId }),
    }))
    if (!saved) return
    toast.success(`${saved.name} saved`)
    announceConnectionsChanged()
    onSaved()
  }

  return (
    <DialogForm
      title={`Edit ${connector.name}`}
      description={sharing ? KIND_NOTE[connector.kind] : "Change its name and what agents may do with it."}
      error={error}
      busy={busy}
      incomplete={incomplete}
      submitLabel="Save"
      onSubmit={submit}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-description`}>Description</FieldLabel>
          <Input
            id={`${id}-description`}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            autoComplete="off"
          />
        </Field>
        {sharing && <sharing.AudienceField audience={audience} onAudienceChange={setAudience} />}
        <ToolsField value={tools} onChange={setTools} connectorId={connector.id} services={connector.services} />
        {multiService && (
          <ServicesField
            services={preset.services}
            selected={services}
            onChange={setServices}
            hint={addsService ? "People sign in again before they can use what you add." : undefined}
          />
        )}
        {provider !== null && (
          <SignInAppField provider={provider} apps={providerApps} value={appId} onChange={setAppId} />
        )}
      </FieldGroup>
    </DialogForm>
  )
}
