import { useId, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { SignInServiceSetting } from "../../../../shared/contracts/connections"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { saveSignInService } from "../api"
import { announceConnectionsChanged } from "../changes"

/**
 * Where Google sign-ins go without an app of your own: Cogpit's sign-in
 * service, or a deployment of it you run. Mount it keyed by the saved address,
 * so a save elsewhere shows here.
 */
export function SignInServiceField({ setting }: { setting: SignInServiceSetting }) {
  const id = useId()
  const [url, setUrl] = useState(setting.url ?? "")
  const { busy, error, run } = useJsonMutation()

  async function save() {
    if (await run(() => saveSignInService(url.trim()))) {
      toast.success("Google sign-ins go through the new address")
      announceConnectionsChanged()
    }
  }

  return (
    <form
      className="sm:pl-12"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>Sign-in service</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={id}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder={setting.defaultUrl ?? undefined}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs md:text-xs"
          />
          <Button type="submit" variant="outline" disabled={busy || url.trim() === (setting.url ?? "")}>Save</Button>
        </div>
        <FieldDescription>
          {setting.defaultUrl === null
            ? "COGPIT_SIGNIN_SERVICE_URL is not a sign-in service's address, so Google needs an app of your own until it is fixed or you enter one here."
            : `It holds the secret of Cogpit's Google app, so you need no app of your own. If you run your own copy of the service, enter its address. Empty goes back to ${setting.defaultUrl}.`}
        </FieldDescription>
        {error && <FieldError>{error}</FieldError>}
      </Field>
    </form>
  )
}
