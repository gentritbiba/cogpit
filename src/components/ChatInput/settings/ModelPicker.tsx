import { ContextWindowControl } from "./ContextWindowControl"
import { useId, useState, type ReactNode } from "react"
import { Plus, Sparkles, Zap } from "lucide-react"
import { openAgentCheck } from "@/components/AgentCheck/AgentCheckHost"
import { Button } from "@/components/ui/button"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Toggle } from "@/components/ui/toggle"
import { useCapability } from "@/hooks/useCapability"
import { capabilitiesFor, type AgentKind } from "@/lib/agents"
import { refreshAgentAvailability } from "@/lib/agents/availability"
import { loadModelCatalog } from "@/hooks/useModelOptions"
import { useSimpleView } from "@/lib/simpleView"
import { cn, type ServiceTierOption } from "@/lib/utils"
import { SettingsSlider } from "./SettingsSlider"
import { AGENT_OPTIONS, useProviderOptions } from "./modelOptions"
import {
  PickerChip,
  PickerList,
  PickerOption,
  PickerPanel,
  PickerSectionLabel,
  pickerSideFor,
} from "./PickerShell"
import type { SettingOption } from "./types"

interface ModelPickerProps {
  agentKind: AgentKind
  /** Absent once a session exists: its provider cannot change. */
  onAgentKindChange?: (agentKind: AgentKind) => void
  accountAgentKind?: AgentKind | null
  selectedModel: string
  resolvedDefaultName: string
  modelOptions: readonly SettingOption[]
  onModelChange: (model: string) => void
  /** Already normalised to one of `effortOptions`, or "" when there are none. */
  selectedEffort: string
  effortOptions: readonly SettingOption[]
  onEffortChange: (effort: string) => void
  fastTier?: ServiceTierOption
  contextWindowTokens?: number | null
  onContextWindowTokensChange?: (tokens: number | null) => void
  fastModeEnabled?: boolean
  onFastModeEnabledChange?: (enabled: boolean) => void
  ultracodeEnabled?: boolean
  /** Absent when the selected model cannot run Ultracode. */
  onUltracodeEnabledChange?: (enabled: boolean) => void
  isNewSession: boolean
}

export function ModelPicker({
  agentKind,
  onAgentKindChange,
  accountAgentKind,
  selectedModel,
  resolvedDefaultName,
  modelOptions,
  onModelChange,
  selectedEffort,
  effortOptions,
  onEffortChange,
  contextWindowTokens,
  onContextWindowTokensChange,
  fastTier,
  fastModeEnabled = false,
  onFastModeEnabledChange,
  ultracodeEnabled = false,
  onUltracodeEnabledChange,
  isNewSession,
}: ModelPickerProps) {
  const capabilities = capabilitiesFor(agentKind)
  const providerOptions = useProviderOptions(agentKind, accountAgentKind)
  const canSetUpAgents = useCapability("configWrite")
  const provider = AGENT_OPTIONS.find((option) => option.value === agentKind)
  const ProviderIcon = provider?.Icon
  const providerLabel = provider?.label ?? agentKind
  const modelLabel = modelOptions.find((option) => option.value === selectedModel)?.label ?? resolvedDefaultName
  const selectedEffortOption = effortOptions.find((option) => option.value === selectedEffort)
  // A running session keeps its provider, so there is nothing to choose.
  const showProviders = !!onAgentKindChange && (providerOptions.length > 1 || canSetUpAgents)

  // A row for every option the provider has, greyed out when the selected
  // model lacks it, so switching models explains what changed instead of
  // silently dropping a control.
  const [simple] = useSimpleView()
  const showEffort = capabilities.reasoningEffort
  const showContext = !simple && capabilities.configurableContextWindow && !!onContextWindowTokensChange
  const showFast = !simple && capabilities.fastTier
  const showUltracode = !simple && capabilities.ultracode
  const fastAvailable = !!fastTier && !!onFastModeEnabledChange
  const ultracodeAvailable = !!onUltracodeEnabledChange
  const fastOn = fastModeEnabled && fastAvailable
  const ultracodeOn = ultracodeEnabled && ultracodeAvailable

  const effortCaption = selectedEffortOption?.description

  const chipLabel = [providerLabel, modelLabel, selectedEffortOption?.label].filter(Boolean).join(" · ")
  const chipState = [
    fastOn ? "Fast mode on" : null,
    ultracodeOn ? "Ultracode on" : null,
  ].filter(Boolean).join(", ")

  const [open, setOpen] = useState(false)
  const providerLabelId = useId()
  const modelLabelId = useId()
  const effortLabelId = useId()

  return (
    <Popover modal={false} open={open} onOpenChange={(next) => { setOpen(next); if (next) { void loadModelCatalog(); void refreshAgentAvailability() } }}>
      <PopoverTrigger
        render={(
          <PickerChip
            aria-label={chipState ? `${chipLabel} (${chipState})` : chipLabel}
            title={chipState ? `${chipLabel} · ${chipState}` : undefined}
          />
        )}
      >
        {ProviderIcon && <ProviderIcon data-icon="inline-start" />}
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate">{modelLabel}</span>
          {selectedEffortOption && (
            <>
              <span className="text-muted-foreground/60" aria-hidden>·</span>
              <span className="shrink-0 text-muted-foreground">{selectedEffortOption.label}</span>
            </>
          )}
        </span>
        {fastOn && <Zap className="size-3 shrink-0 fill-current" aria-hidden />}
        {ultracodeOn && <Sparkles className="size-3 shrink-0 fill-current" aria-hidden />}
      </PopoverTrigger>

      <PickerPanel
        side={pickerSideFor(isNewSession)}
        align="end"
        aria-label="Model settings"
        className={cn("max-w-[calc(100vw-1.5rem)]", showProviders ? "w-[34rem]" : "w-96")}
      >
        <div className={cn("grid min-h-0 flex-1 overflow-hidden", showProviders ? "grid-cols-[10.5rem_minmax(0,1fr)]" : "grid-cols-1")}>
          {showProviders && (
            <div className="flex min-h-0 flex-col overflow-y-auto border-r bg-muted/30 p-1.5">
              <PickerSectionLabel id={providerLabelId}>Provider</PickerSectionLabel>
              <PickerList
                value={agentKind}
                onValueChange={onAgentKindChange}
                aria-labelledby={providerLabelId}
              >
                {providerOptions.map((option) => (
                  <PickerOption
                    key={option.value}
                    value={option.value}
                    title={option.label}
                    icon={option.Icon}
                  />
                ))}
              </PickerList>
              {canSetUpAgents && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="mt-auto justify-start px-2 text-muted-foreground"
                  onClick={() => { setOpen(false); openAgentCheck() }}
                >
                  <Plus data-icon="inline-start" />
                  Set up another
                </Button>
              )}
            </div>
          )}

          <div className="flex min-h-0 flex-col p-1.5">
            <div className="flex items-center justify-between gap-2 pr-0.5">
              <PickerSectionLabel id={modelLabelId}>Model</PickerSectionLabel>
              {(showContext || showFast || showUltracode) && (
                <div className="flex items-center gap-1">
                  {showContext && (
                    <ContextWindowControl value={contextWindowTokens ?? null} onChange={onContextWindowTokensChange!} />
                  )}
                  {showFast && (
                    <ModeToggle
                      label="Fast mode"
                      pressed={fastOn}
                      onPressedChange={(next) => onFastModeEnabledChange?.(next)}
                      disabled={!fastAvailable}
                      title={fastAvailable
                        ? `Fast mode · ${fastTier?.description ?? "Lower latency with increased usage"}`
                        : `Fast mode isn't offered for ${modelLabel}`}
                    >
                      <Zap className={cn(fastOn && "fill-current")} />
                    </ModeToggle>
                  )}
                  {showUltracode && (
                    <ModeToggle
                      label="Ultracode"
                      pressed={ultracodeOn}
                      onPressedChange={(next) => onUltracodeEnabledChange?.(next)}
                      disabled={!ultracodeAvailable}
                      title={ultracodeAvailable
                        ? "Ultracode · Standing multi-agent orchestration at any effort"
                        : `Ultracode isn't available for ${modelLabel}`}
                    >
                      <Sparkles className={cn(ultracodeOn && "fill-current")} />
                      Ultracode
                    </ModeToggle>
                  )}
                </div>
              )}
            </div>
            <PickerList
              value={selectedModel}
              onValueChange={onModelChange}
              aria-labelledby={modelLabelId}
              className="max-h-56 min-h-0 flex-1 overflow-y-auto"
            >
              {modelOptions.map((option) => (
                <PickerOption
                  key={option.value}
                  value={option.value}
                  title={option.menuLabel ?? option.label}
                  description={option.description}
                />
              ))}
            </PickerList>
          </div>
        </div>

        {showEffort && (
          <div className="shrink-0 border-t px-2 pb-1.5 pt-2">
            <div className="flex items-baseline justify-between gap-3 px-1.5">
              <PickerSectionLabel id={effortLabelId} className="flex items-baseline gap-1.5 p-0">
                Reasoning
                {selectedEffortOption && (
                  <span
                    key={selectedEffortOption.value}
                    className="text-xs font-medium normal-case tracking-normal text-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-200"
                  >
                    {selectedEffortOption.label}
                  </span>
                )}
              </PickerSectionLabel>
              {effortCaption && (
                <span className="truncate text-[11px] leading-4 text-muted-foreground">{effortCaption}</span>
              )}
            </div>
            {effortOptions.length > 0
              ? (
                <SettingsSlider
                  options={effortOptions}
                  value={selectedEffort}
                  onChange={onEffortChange}
                  labelId={effortLabelId}
                />
              )
              : (
                <p className="px-1.5 pb-1 text-xs leading-5 text-muted-foreground">
                  Not adjustable for {modelLabel}.
                </p>
              )}
          </div>
        )}
      </PickerPanel>
    </Popover>
  )
}

interface ModeToggleProps {
  label: string
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
  disabled?: boolean
  title?: string
  children: ReactNode
}

/** A compact on/off chip for a session mode, lit like a pressed effort segment. */
function ModeToggle({ label, pressed, onPressedChange, disabled, title, children }: ModeToggleProps) {
  return (
    <Toggle
      variant="outline"
      size="sm"
      pressed={pressed}
      onPressedChange={onPressedChange}
      disabled={disabled}
      aria-label={label}
      title={title}
      className="h-6 gap-1 px-1.5 text-xs text-muted-foreground data-pressed:bg-primary data-pressed:text-primary-foreground data-pressed:hover:bg-primary/90 [&_svg:not([class*='size-'])]:size-3.5"
    >
      {children}
    </Toggle>
  )
}
