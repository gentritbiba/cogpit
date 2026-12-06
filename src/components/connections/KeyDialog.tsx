import { useId, useState } from "react"
import { ExternalLink } from "lucide-react"
import { toast } from "sonner"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { DialogForm, ScrollingDialog } from "@/components/shared/DialogForm"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import type { JsonResult } from "@/lib/jsonRequest"
import type { ConnectionStatus, MyConnection } from "../../../shared/contracts/connections"
import { pinActiveDevice, type DevicePin } from "@/lib/device"
import { announceConnectionsChanged } from "./changes"
import { connectedNotice } from "./model"
import { SWITCHED } from "./signIn"

interface KeyTarget {
  name: string
  keyHelp: MyConnection["keyHelp"]
  /** Keeps the key, on the machine `pin` names: on the connection, or on one added for it first. */
  save: (key: string, pin: DevicePin) => Promise<JsonResult<ConnectionStatus>>
}

interface KeyDialogProps {
  target: KeyTarget
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function KeyDialog({ target, open, onOpenChange }: KeyDialogProps) {
  return (
    <ScrollingDialog open={open} onOpenChange={onOpenChange}>
      <KeyForm target={target} onSaved={() => onOpenChange(false)} />
    </ScrollingDialog>
  )
}

/** Mounted per open, so the key goes only to the machine and account it was opened on. */
function KeyForm({ target, onSaved }: { target: KeyTarget; onSaved: () => void }) {
  const id = useId()
  const [pin] = useState(pinActiveDevice)
  const [key, setKey] = useState("")
  const { busy, error, setError, run } = useJsonMutation()

  async function submit() {
    if (!pin.current()) return setError(SWITCHED)
    const status = await run(() => target.save(key.trim(), pin))
    if (!status) return
    toast.success(connectedNotice(target.name, status))
    announceConnectionsChanged()
    onSaved()
  }

  return (
    <DialogForm
      title={`Connect ${target.name}`}
      description="Paste the API key. It is stored encrypted and never shown again."
      error={error}
      busy={busy}
      incomplete={!key.trim()}
      submitLabel="Connect"
      onSubmit={submit}
    >
      <Field>
        <FieldLabel htmlFor={`${id}-key`}>API key</FieldLabel>
        <Input
          id={`${id}-key`}
          type="password"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
        {target.keyHelp && <KeyHelp help={target.keyHelp} />}
      </Field>
    </DialogForm>
  )
}

/** Where to find the key. */
export function KeyHelp({ help }: { help: NonNullable<KeyTarget["keyHelp"]> }) {
  return (
    <FieldDescription>
      {help.text}
      {help.url && (
        <>
          {" "}
          <a href={help.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-baseline gap-1">
            Get your key
            <ExternalLink aria-hidden="true" className="size-3 translate-y-0.5" />
          </a>
        </>
      )}
    </FieldDescription>
  )
}
