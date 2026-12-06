import { useId } from "react"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ProviderId, SignInApp } from "../../../../shared/contracts/connections"
import { PROVIDER_LABEL } from "./labels"

interface SignInAppFieldProps {
  provider: ProviderId
  apps: readonly SignInApp[]
  value: string | null
  onChange: (appId: string) => void
}

/** Which of a provider's sign-in apps to use; nothing to ask while there is only one. */
export function SignInAppField({ provider, apps, value, onChange }: SignInAppFieldProps) {
  const id = useId()
  if (apps.length < 2) return null
  return (
    <Field>
      <FieldLabel id={id}>{PROVIDER_LABEL[provider]} sign-in</FieldLabel>
      <Select
        items={apps.map((app) => ({ value: app.id, label: app.label }))}
        value={value}
        onValueChange={(next) => { if (next) onChange(next) }}
      >
        <SelectTrigger aria-labelledby={id} className="w-full"><SelectValue placeholder="Choose one" /></SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {apps.map((app) => <SelectItem key={app.id} value={app.id}>{app.label}</SelectItem>)}
          </SelectGroup>
        </SelectContent>
      </Select>
      <FieldDescription>Which of your sign-in apps people go through.</FieldDescription>
    </Field>
  )
}
