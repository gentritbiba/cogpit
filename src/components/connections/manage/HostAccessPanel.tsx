import { useId } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { FieldError } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import type { HostAccess } from "../../../../shared/contracts/connections"
import { useJsonMutation } from "@/hooks/useJsonMutation"
import { saveHostAccess } from "../api"
import { announceConnectionsChanged } from "../changes"
import { useConnectionSharing } from "../sharing"

const LOGINS = ["ChatGPT", "Claude"]

/** What each choice is, said for a server people share or for one owner's computer. */
function settings(shared: boolean): ReadonlyArray<{ key: keyof HostAccess; title: string; description: string }> {
  return [
    {
      key: "accounts",
      title: `Accounts connected in ${LOGINS.join(" and ")}`,
      description: shared
        ? `Agents can use the Google, Slack and other accounts connected to the shared ${LOGINS.join(" or ")} login. Turn this off once people connect their own.`
        : `Agents can use the Google, Slack and other accounts connected to your ${LOGINS.join(" or ")} login.`,
    },
    {
      key: "servers",
      title: "Tools set up on this computer",
      description: shared
        ? "Agents can use the extra tools installed on this server or in a project, with the logins saved there."
        : "Agents can use the extra tools installed on this computer or in a project, with the logins saved there.",
    },
  ]
}

interface HostAccessPanelProps {
  access: HostAccess
  /** Shows a choice at once, and what the server then made of it. */
  onChange: (access: HostAccess) => void
}

/** Whether agents may use what is signed in on the server itself, outside anyone's own connections. */
export function HostAccessPanel({ access, onChange }: HostAccessPanelProps) {
  const id = useId()
  const shared = useConnectionSharing() !== null
  const { busy, error, run } = useJsonMutation()

  async function choose(key: keyof HostAccess, on: boolean) {
    const next: HostAccess = { ...access, [key]: on ? "everyone" : "nobody" }
    onChange(next)
    const saved = await run(() => saveHostAccess(next))
    onChange(saved ?? access)
    announceConnectionsChanged()
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Accounts signed in on this computer</CardTitle>
        <CardDescription>Not tied to a person. Any agent that uses them acts as these accounts.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="divide-y">
          {settings(shared).map(({ key, title, description }) => (
            <li key={key} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-6">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span id={`${id}-${key}`} className="text-sm font-medium text-foreground">{title}</span>
                <span className="text-xs/relaxed text-muted-foreground">{description}</span>
              </div>
              <label className="flex w-fit shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <span id={`${id}-${key}-use`}>Agents may use these</span>
                <Switch
                  checked={access[key] === "everyone"}
                  readOnly={busy}
                  onCheckedChange={(checked) => void choose(key, checked)}
                  aria-labelledby={`${id}-${key} ${id}-${key}-use`}
                />
              </label>
            </li>
          ))}
        </ul>
        {error && <FieldError>{error}</FieldError>}
      </CardContent>
    </Card>
  )
}
