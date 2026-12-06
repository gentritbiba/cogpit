import type { ConnectorPreset, MyConnection } from "../../../shared/contracts/connections"
import { ConnectionIcon } from "./ConnectionIcon"
import { PresetConnectButton, PresetConnectProgress } from "./PresetConnectControls"
import { usePresetConnect, type PresetSetup } from "./usePresetConnect"

/** The built-in services nobody added yet, in the order Cogpit lists them. */
export function servicesToAdd(
  presets: readonly ConnectorPreset[],
  added: readonly { presetId: string | null }[],
): ConnectorPreset[] {
  const taken = new Set(added.flatMap(({ presetId }) => presetId ?? []))
  return presets.filter(({ id }) => !taken.has(id))
}

interface ServicesToConnectProps {
  setup: PresetSetup & { connectors: readonly { presetId: string | null }[] }
  connections: readonly MyConnection[]
}

/** Every built-in service the caller has yet to add, grouped as the service list groups them, each a click from connected. */
export function ServicesToConnect({ setup, connections }: ServicesToConnectProps) {
  const services = servicesToAdd(setup.presets, [...setup.connectors, ...connections])
  if (services.length === 0) return null
  const groups = [...new Set(services.map(({ group }) => group))]
  return (
    <section aria-label="Connect a service" className="flex flex-col gap-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-sm font-medium">Connect a service</h3>
        <p className="text-xs text-muted-foreground">Pick one and sign in. Agents use it only when you ask.</p>
      </div>
      {groups.map((group) => (
        <section key={group} aria-label={group} className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">{group}</h4>
          <ul className="grid gap-3 md:grid-cols-2">
            {services.filter((service) => service.group === group).map((service) => (
              <ServiceTile key={service.id} preset={service} setup={setup} />
            ))}
          </ul>
        </section>
      ))}
    </section>
  )
}

function ServiceTile({ preset, setup }: { preset: ConnectorPreset; setup: PresetSetup }) {
  const connect = usePresetConnect(preset, setup)
  return (
    <li aria-label={preset.name} className="flex flex-col gap-3 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
      <div className="flex items-start gap-3">
        <ConnectionIcon presetId={preset.id} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-foreground">{preset.name}</span>
          <span className="line-clamp-2 text-xs/relaxed text-muted-foreground">{preset.description}</span>
        </div>
        <PresetConnectButton connect={connect} />
      </div>
      <PresetConnectProgress connect={connect} className="pl-12" />
    </li>
  )
}
