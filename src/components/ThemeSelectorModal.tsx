import { useEffect } from "react"
import { Palette, Check } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui/toggle-group"
import { Switch } from "@/components/ui/switch"
import { useDeviceId, useMachines } from "@/contexts/DevicePaneContext"
import { LOCAL_DEVICE_ID } from "@/lib/device"
import { type ThemeId, themes } from "@/lib/themes"
import { chatWidths, useChatWidth } from "@/lib/chatWidth"
import { setMachineSwipe, useMachineSwipe } from "@/lib/machineSwipe"

interface ThemeSelectorModalProps {
  open: boolean
  onClose: () => void
  currentTheme: ThemeId
  onSelectTheme: (id: ThemeId) => void
  onPreviewTheme: (id: ThemeId | null) => void
}

export function ThemeSelectorModal({ open, onClose, onSelectTheme, ...props }: ThemeSelectorModalProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent className="max-h-[90dvh] gap-5 overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Palette className="size-4" /> Appearance
          </DialogTitle>
          <DialogDescription>Preview a color theme and set the chat width.</DialogDescription>
        </DialogHeader>
        {open && <AppearanceSettings {...props} onSelectTheme={(id) => {
          onSelectTheme(id)
          onClose()
        }} />}
      </DialogContent>
    </Dialog>
  )
}

export function AppearanceSettings({
  currentTheme,
  onSelectTheme,
  onPreviewTheme,
}: Omit<ThemeSelectorModalProps, "open" | "onClose">) {
  const [chatWidth, setChatWidth] = useChatWidth()
  const machines = useMachines()
  const deviceId = useDeviceId()
  const machineName = deviceId === LOCAL_DEVICE_ID
    ? "this machine"
    : machines.find((machine) => machine.id === deviceId)?.name ?? "this machine"
  const swipe = useMachineSwipe()

  useEffect(() => () => onPreviewTheme(null), [onPreviewTheme])

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-sm font-medium">Color theme</h3>
        {machines.length > 1 && (
          <p className="mt-1 text-xs text-muted-foreground">The theme belongs to {machineName}. Everyone who opens it sees this theme.</p>
        )}
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3" onMouseLeave={() => onPreviewTheme(null)}>
          {themes.map(({ id, name, swatches }) => (
            <button
              type="button"
              key={id}
              aria-pressed={currentTheme === id}
              className="overflow-hidden rounded-xl border text-left outline-offset-4 hover:border-foreground/50 aria-pressed:border-foreground aria-pressed:ring-1 aria-pressed:ring-foreground"
              onClick={() => onSelectTheme(id)}
              onMouseEnter={() => onPreviewTheme(id)}
              onFocus={() => onPreviewTheme(id)}
              onBlur={() => onPreviewTheme(null)}
            >
              <span aria-hidden className="flex h-20 gap-3 border-b p-2" style={{ background: swatches[0], color: swatches[4] }}>
                <span className="flex w-1/4 flex-col gap-1 rounded p-1.5" style={{ background: swatches[2] }}>
                  <span className="mb-1 size-2 rounded-full bg-current" />
                  <span className="h-1 rounded bg-current" />
                  <span className="h-1 w-2/3 rounded bg-current" />
                </span>
                <span className="flex flex-1 flex-col gap-1 py-1">
                  <span className="h-3 w-3/5 self-end rounded-lg bg-current" />
                  <span className="mt-1 h-1 rounded bg-current" />
                  <span className="h-1 w-3/4 rounded bg-current" />
                  <span className="mt-auto h-3 rounded-full border border-current" style={{ background: swatches[1] }} />
                </span>
              </span>
              <span className="flex items-center justify-between gap-1 px-2.5 py-2 text-xs font-medium">
                {name}{currentTheme === id && <Check className="size-3.5" />}
              </span>
            </button>
          ))}
        </div>
      </div>
      {machines.length > 1 && (
        <label className="flex cursor-pointer items-center gap-3 border-t px-4 py-3">
          <span className="flex flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">Swipe between machines</span>
            <span className="text-xs text-muted-foreground">Two fingers sideways on the trackpad, where nothing scrolls sideways.</span>
          </span>
          <Switch checked={swipe} onCheckedChange={setMachineSwipe} />
        </label>
      )}

      <div className="border-t pt-5">
        <div className="pb-3 text-sm font-medium">Chat width</div>
        <ToggleGroup
          aria-label="Chat width"
          value={[chatWidth]}
          className="w-full items-stretch gap-1 rounded-lg border bg-muted/40 p-1"
        >
          {chatWidths.map((width) => (
            <ToggleGroupItem
              key={width.id}
              value={width.id}
              className="min-w-0 flex-1 px-1 text-xs text-muted-foreground data-pressed:bg-accent data-pressed:text-accent-foreground"
              onClick={() => setChatWidth(width.id)}
            >
              {width.name}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    </div>
  )
}
