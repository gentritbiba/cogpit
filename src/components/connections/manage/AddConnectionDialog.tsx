import { useState } from "react"
import type { AdminConnectionsResponse, AdminConnector, ConnectorPreset, MyConnection, ProviderId } from "../../../../shared/contracts/connections"
import { ScrollingDialog } from "@/components/shared/DialogForm"
import { ConnectorAdded } from "./ConnectorAdded"
import { PROVIDER_LABEL, presetOf, providerOf } from "./labels"
import { NewConnectorForm } from "./NewConnectorForm"
import { PresetPicker } from "./PresetPicker"
import { presetKeyHelp } from "./sharedTarget"

/** Where adding begins: at the list of services, or at one already picked. */
export type AddStart = "list" | ConnectorPreset

interface AddConnectionProps {
  start: AddStart
  admin: AdminConnectionsResponse
  /** The caller's own connections, to offer theirs once one is added. */
  mine: readonly MyConnection[]
  onSetUpApp: (provider: ProviderId) => void
  onClose: () => void
}

interface AddConnectionDialogProps extends AddConnectionProps {
  open: boolean
}

export function AddConnectionDialog({ open, ...props }: AddConnectionDialogProps) {
  return (
    <ScrollingDialog open={open} onOpenChange={(next) => { if (!next) props.onClose() }} wide>
      <AddConnection {...props} />
    </ScrollingDialog>
  )
}

type Step =
  | { name: "pick" }
  | { name: "form"; preset: ConnectorPreset | null }
  | { name: "added"; connector: AdminConnector }

/** Mounted per open, so every open starts where it was asked to. */
function AddConnection({ start, onClose, admin, mine, onSetUpApp }: AddConnectionProps) {
  const [step, setStep] = useState<Step>(() => (start === "list" ? { name: "pick" } : { name: "form", preset: start }))

  switch (step.name) {
    case "pick":
      return (
        <PresetPicker
          presets={admin.presets}
          added={new Set(admin.connectors.flatMap(({ presetId }) => presetId ?? []))}
          onPick={(preset) => setStep({ name: "form", preset })}
        />
      )
    case "form":
      return (
        <NewConnectorForm
          preset={step.preset}
          apps={admin.apps}
          signInService={admin.signInService}
          onBack={() => setStep({ name: "pick" })}
          onCreated={(connector) => setStep({ name: "added", connector })}
        />
      )
    case "added": {
      // The list knows more as soon as it is read again: whether the sign-in is done.
      const connector = admin.connectors.find(({ id }) => id === step.connector.id) ?? step.connector
      const preset = presetOf(admin.presets, connector.presetId)
      const provider = providerOf(preset)
      return (
        <ConnectorAdded
          connector={connector}
          keyHelp={presetKeyHelp(preset)}
          own={mine.find(({ id }) => id === connector.id) ?? null}
          setUp={provider === null ? undefined : {
            label: `Set up ${PROVIDER_LABEL[provider]} sign-in`,
            onOpen: () => {
              onClose()
              onSetUpApp(provider)
            },
          }}
          onDone={onClose}
        />
      )
    }
  }
}
