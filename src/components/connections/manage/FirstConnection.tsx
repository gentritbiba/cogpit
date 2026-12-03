import { Button } from "@/components/ui/button"
import type { ConnectorPreset } from "../../../../shared/contracts/connections"
import { useConnectionSharing } from "../sharing"
import { PresetButton } from "./PresetPicker"

const SHOWN = 6

interface FirstConnectionProps {
  presets: readonly ConnectorPreset[]
  onPick: (preset: ConnectorPreset) => void
  onSeeAll: () => void
}

/** What whoever manages connections sees before there is any. */
export function FirstConnection({ presets, onPick, onSeeAll }: FirstConnectionProps) {
  const shared = useConnectionSharing() !== null
  return (
    <section aria-labelledby="first-connection" className="flex flex-col gap-4 rounded-xl bg-card p-4 ring-1 ring-foreground/10 sm:p-5">
      <div className="flex flex-col gap-1">
        <h3 id="first-connection" className="text-base font-medium">Add your first connection</h3>
        <p className="text-sm text-muted-foreground">
          {shared
            ? "Pick a service your team works with. Everyone then connects their own account in one click, and agents use it when they ask."
            : "Pick a service you work with. Connect your account in one click, and agents use it when you ask."}
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {presets.slice(0, SHOWN).map((preset) => (
          <PresetButton key={preset.id} preset={preset} onPick={() => onPick(preset)} />
        ))}
      </div>
      <Button variant="ghost" size="sm" className="self-start" onClick={onSeeAll}>See all services</Button>
    </section>
  )
}
