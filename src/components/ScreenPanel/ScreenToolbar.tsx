import { memo } from "react"
import { ClipboardCopy, Ellipsis, Eye, Keyboard, Maximize, Minimize, Monitor, MousePointer2, Scan, Square, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { ScreenDisplay } from "../../../shared/screen/types"
import { SPECIAL_KEYS, type ScreenScale } from "./screenInput"

/**
 * The panel's controls: which display, how big, whether the pointer and keys
 * go to the screen, and the keys this machine would keep for itself.
 * Controls the screen does not allow are not shown; without a screen on show
 * only the title and Close remain.
 */

export interface ScreenToolbarProps {
  live: boolean
  displays: ScreenDisplay[]
  display: string | null
  onDisplay: (id: string) => void
  scale: ScreenScale
  onScale: (scale: ScreenScale) => void
  /** The screen's mode lets people control it. */
  canControl: boolean
  control: boolean
  onControl: (control: boolean) => void
  onSendKeys: (keys: string[]) => void
  /** The picture is the one keys would reach; until then Send keys waits. */
  keysReady: boolean
  /** Present when the remote clipboard can be read. */
  onCopyClipboard?: () => void
  /** The panel's root while it fills the display; menus open inside it, or the browser would not show them. */
  fullscreenRoot: HTMLElement | null
  onFullscreen: () => void
  onClose: () => void
  /** Too narrow for every button: size, clipboard and full screen go into a menu. */
  narrow?: boolean
}

function displayLabel(display: ScreenDisplay): string {
  return `${display.name || display.id} · ${display.width}×${display.height}${display.primary ? " · main" : ""}`
}

function DisplayPicker({ displays, display, onDisplay, container }: Pick<ScreenToolbarProps, "displays" | "display" | "onDisplay"> & { container: HTMLElement | undefined }) {
  const selected = displays.find((candidate) => candidate.id === display) ?? null
  if (displays.length < 2) {
    return <span className="min-w-0 truncate text-xs text-muted-foreground">{selected ? displayLabel(selected) : "Screen"}</span>
  }
  return (
    <Select value={display ?? undefined} onValueChange={(value) => value && onDisplay(value)}>
      <SelectTrigger size="sm" aria-label="Display" className="max-w-56 min-w-16">
        <SelectValue>
          <span className="truncate">{selected ? displayLabel(selected) : "Display"}</span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent container={container} className="w-auto">
        <SelectGroup>
          {displays.map((candidate) => (
            <SelectItem key={candidate.id} value={candidate.id}>{displayLabel(candidate)}</SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function SpecialKeysMenu({ onSendKeys, keysReady, container }: Pick<ScreenToolbarProps, "onSendKeys" | "keysReady"> & { container: HTMLElement | undefined }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Send keys" title="Send keys" disabled={!keysReady} />}>
        <Keyboard data-icon="inline-start" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60" container={container}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>Keys your computer keeps for itself</DropdownMenuLabel>
          {SPECIAL_KEYS.map((combo) => (
            <DropdownMenuItem key={combo.label} onClick={() => onSendKeys(combo.keys)}>{combo.label}</DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function MoreMenu({ scale, onScale, onCopyClipboard, fullscreen, onFullscreen, container }: Pick<ScreenToolbarProps, "scale" | "onScale" | "onCopyClipboard" | "onFullscreen"> & {
  fullscreen: boolean
  container: HTMLElement | undefined
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More" title="More" />}>
        <Ellipsis data-icon="inline-start" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60" container={container}>
        <DropdownMenuRadioGroup
          value={scale}
          onValueChange={(next) => {
            if (next === "fit" || next === "actual") onScale(next)
          }}
        >
          <DropdownMenuRadioItem value="fit"><Scan />Fit to panel</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="actual"><Square />Actual size (1:1)</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {onCopyClipboard && <DropdownMenuItem onClick={onCopyClipboard}><ClipboardCopy />Copy the screen’s clipboard</DropdownMenuItem>}
        <DropdownMenuItem onClick={onFullscreen}>
          {fullscreen ? <Minimize /> : <Maximize />}
          {fullscreen ? "Exit full screen" : "Full screen"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const ScreenToolbar = memo(function ScreenToolbar({
  live,
  displays,
  display,
  onDisplay,
  scale,
  onScale,
  canControl,
  control,
  onControl,
  onSendKeys,
  keysReady,
  onCopyClipboard,
  fullscreenRoot,
  onFullscreen,
  onClose,
  narrow = false,
}: ScreenToolbarProps) {
  const fullscreen = fullscreenRoot !== null
  return (
    <div className="@container/screen-bar flex h-10 shrink-0 items-center gap-1.5 border-b px-2">
      {!narrow && <Monitor aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      {live ? <DisplayPicker displays={displays} display={display} onDisplay={onDisplay} container={fullscreenRoot ?? undefined} /> : <span className="text-xs font-medium">Screen</span>}
      <span className="flex-1" />

      {live && (
        <>
          {!narrow && (
            <ToggleGroup
              aria-label="Size"
              value={[scale]}
              onValueChange={(values) => {
                const next = values[0]
                if (next === "fit" || next === "actual") onScale(next)
              }}
              variant="outline"
              size="sm"
              spacing={0}
            >
              <ToggleGroupItem value="fit" aria-label="Fit to panel" title="Fit to panel"><Scan /></ToggleGroupItem>
              <ToggleGroupItem value="actual" aria-label="Actual size" title="Actual size (1:1)"><Square /></ToggleGroupItem>
            </ToggleGroup>
          )}

          {canControl && (
            <ToggleGroup
              aria-label="Input"
              value={[control ? "control" : "view"]}
              onValueChange={(values) => {
                const next = values[0]
                if (next === "view" || next === "control") onControl(next === "control")
              }}
              variant="outline"
              size="sm"
              spacing={0}
            >
              <ToggleGroupItem value="view" aria-label="View only" title="View only">
                <Eye />
                <span className="hidden @lg/screen-bar:inline">View</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="control" aria-label="Control" title="Send your mouse and keyboard to the screen">
                <MousePointer2 />
                <span className="hidden @lg/screen-bar:inline">Control</span>
              </ToggleGroupItem>
            </ToggleGroup>
          )}

          {control && <SpecialKeysMenu onSendKeys={onSendKeys} keysReady={keysReady} container={fullscreenRoot ?? undefined} />}

          {narrow && (
            <MoreMenu
              scale={scale}
              onScale={onScale}
              onCopyClipboard={onCopyClipboard}
              fullscreen={fullscreen}
              onFullscreen={onFullscreen}
              container={fullscreenRoot ?? undefined}
            />
          )}

          {!narrow && onCopyClipboard && (
            <Button variant="ghost" size="icon-sm" aria-label="Copy the screen's clipboard" title="Copy the screen’s clipboard" onClick={onCopyClipboard}>
              <ClipboardCopy data-icon="inline-start" />
            </Button>
          )}

          {!narrow && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={fullscreen ? "Exit full screen" : "Full screen"}
              title={fullscreen ? "Exit full screen" : "Full screen"}
              onClick={onFullscreen}
            >
              {fullscreen ? <Minimize data-icon="inline-start" /> : <Maximize data-icon="inline-start" />}
            </Button>
          )}
        </>
      )}

      <Button variant="ghost" size="icon-sm" aria-label="Close screen panel" onClick={onClose}>
        <X data-icon="inline-start" />
      </Button>
    </div>
  )
})
