import { useState } from "react"
import { Link2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { ConnectorPreset } from "../../../../shared/contracts/connections"
import { ConnectionIcon } from "../ConnectionIcon"

interface PresetPickerProps {
  presets: readonly ConnectorPreset[]
  /** Presets there is a connection of already. */
  added: ReadonlySet<string>
  /** Null is a custom address. */
  onPick: (preset: ConnectorPreset | null) => void
}

export function PresetPicker({ presets, added, onPick }: PresetPickerProps) {
  const [query, setQuery] = useState("")
  const words = query.trim().toLowerCase()
  const matches = presets.filter(({ name, description, group }) =>
    !words || `${name} ${description} ${group}`.toLowerCase().includes(words))
  const groups = [...new Set(matches.map(({ group }) => group))]

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add a connection</DialogTitle>
        <DialogDescription>Pick the service people should be able to use.</DialogDescription>
      </DialogHeader>
      <Input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search services"
        aria-label="Search services"
        autoFocus
      />
      <div className="flex flex-col gap-4">
        {groups.map((group) => (
          <section key={group} aria-label={group} className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{group}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              {matches.filter((preset) => preset.group === group).map((preset) => (
                <PresetButton key={preset.id} preset={preset} added={added.has(preset.id)} onPick={() => onPick(preset)} />
              ))}
            </div>
          </section>
        ))}
        {groups.length === 0 && (
          <p className="text-sm text-muted-foreground">Nothing by that name. Add it by its address instead.</p>
        )}
        <button type="button" onClick={() => onPick(null)} className={TILE}>
          <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/80">
            <Link2 className="size-4.5" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="text-sm font-medium">Custom address</span>
            <span className="text-xs/relaxed text-muted-foreground">Any other service with an MCP server URL.</span>
          </span>
        </button>
      </div>
    </>
  )
}

const TILE =
  "flex min-w-0 items-start gap-3 rounded-lg border p-3 text-left outline-none transition-colors duration-100 hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"

interface PresetButtonProps {
  preset: ConnectorPreset
  added?: boolean
  onPick: () => void
}

export function PresetButton({ preset, added = false, onPick }: PresetButtonProps) {
  return (
    <button type="button" onClick={onPick} className={TILE}>
      <ConnectionIcon presetId={preset.id} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{preset.name}</span>
          {added && <Badge variant="secondary">Added</Badge>}
        </span>
        <span className="line-clamp-2 text-xs/relaxed text-muted-foreground">{preset.description}</span>
      </span>
    </button>
  )
}
