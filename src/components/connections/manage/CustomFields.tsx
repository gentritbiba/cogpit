import { useId } from "react"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { ConnectorAuth } from "../../../../shared/contracts/connections"
import { ChoiceCards, type Choice } from "@/components/shared/ChoiceCards"

const DEFAULT_AUTH: Record<ConnectorAuth["type"], ConnectorAuth> = {
  oauth: { type: "oauth", appId: null, scopes: [] },
  key: { type: "key", header: "Authorization", prefix: "Bearer " },
  none: { type: "none" },
}

export const CUSTOM_AUTH = DEFAULT_AUTH.oauth

const SIGN_INS: readonly Choice<ConnectorAuth["type"]>[] = [
  { value: "oauth", title: "Sign-in page", description: "On the service's own page." },
  { value: "key", title: "API key", description: "Pasted in here." },
  { value: "none", title: "None", description: "Open to this server." },
]

export interface CustomAddress {
  url: string
  auth: ConnectorAuth
}

/** Whether the address could be one; the server has the last word. */
export function isServiceAddress(url: string): boolean {
  return /^https?:\/\/[^\s/]+/i.test(url.trim())
}

interface CustomFieldsProps {
  value: CustomAddress
  onChange: (value: CustomAddress) => void
}

/** What a preset would have known about the service. */
export function CustomFields({ value, onChange }: CustomFieldsProps) {
  const id = useId()
  const { url, auth } = value
  return (
    <>
      <Field>
        <FieldLabel htmlFor={`${id}-url`}>MCP server URL</FieldLabel>
        <Input
          id={`${id}-url`}
          type="url"
          inputMode="url"
          value={url}
          onChange={(event) => onChange({ url: event.target.value, auth })}
          placeholder="https://example.com/mcp"
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
      </Field>
      <Field>
        <FieldLabel id={`${id}-auth`}>How people sign in</FieldLabel>
        <ChoiceCards
          aria-labelledby={`${id}-auth`}
          value={auth.type}
          onChange={(type) => onChange({ url, auth: DEFAULT_AUTH[type] })}
          choices={SIGN_INS}
        />
      </Field>
      {auth.type === "key" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`${id}-header`}>Header</FieldLabel>
            <Input
              id={`${id}-header`}
              value={auth.header}
              onChange={(event) => onChange({ url, auth: { ...auth, header: event.target.value } })}
              spellCheck={false}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-prefix`}>Text before the key</FieldLabel>
            <Input
              id={`${id}-prefix`}
              value={auth.prefix}
              onChange={(event) => onChange({ url, auth: { ...auth, prefix: event.target.value } })}
              spellCheck={false}
            />
          </Field>
          <FieldDescription className="sm:col-span-2">
            The service&apos;s documentation says where it expects its key. Most use these.
          </FieldDescription>
        </div>
      )}
    </>
  )
}
