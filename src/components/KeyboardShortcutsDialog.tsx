import { useEffect, useState } from "react"
import { useReportFeature } from "@/hooks/useReportFeature"
import { Keyboard, RotateCcw, Search } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  KEYBINDING_DEFINITIONS,
  KEYBINDING_GROUPS,
  findKeybindingConflict,
  formatShortcut,
  getResolvedKeybindings,
  resetAllKeybindings,
  resetKeybinding,
  setKeybinding,
  shortcutFromKeyboardEvent,
  type KeybindingCommand,
} from "@/lib/keybindings"

interface KeyboardShortcutsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const modifierKeys = new Set(["Alt", "Control", "Meta", "Shift"])

export function KeyboardShortcutsDialog({ open, onOpenChange }: KeyboardShortcutsDialogProps) {
  useReportFeature("keyboard_shortcuts.open", open)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl gap-0 overflow-hidden p-0" showCloseButton={false}>
        <DialogHeader className="p-4 pb-3">
          <DialogTitle className="flex items-center gap-2">
            <Keyboard data-icon="inline-start" aria-hidden="true" className="size-4" />
            Keyboard shortcuts
          </DialogTitle>
          <DialogDescription>
            Click a shortcut, then press a new key combination. Changes are saved on this device.
          </DialogDescription>
        </DialogHeader>
        <Separator />
        {open && <ShortcutSettings />}
      </DialogContent>
    </Dialog>
  )
}

export function ShortcutSettings() {
  const [query, setQuery] = useState("")
  const [recording, setRecording] = useState<KeybindingCommand | null>(null)
  const [conflict, setConflict] = useState<string | null>(null)
  const [bindings, setBindings] = useState(getResolvedKeybindings)

  useEffect(() => {
    if (!recording) return
    const recordingCommand = recording
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setRecording(null)
        setConflict(null)
        return
      }
      if (modifierKeys.has(event.key)) return

      event.preventDefault()
      event.stopPropagation()
      const shortcut = shortcutFromKeyboardEvent(event)
      const duplicate = findKeybindingConflict(shortcut, recordingCommand)
      if (duplicate) {
        setConflict(`Already assigned to “${duplicate.label}”.`)
        return
      }
      setKeybinding(recordingCommand, shortcut)
      setBindings(getResolvedKeybindings())
      setRecording(null)
      setConflict(null)
    }
    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [recording])

  const normalizedQuery = query.trim().toLowerCase()
  const filtered = normalizedQuery
    ? KEYBINDING_DEFINITIONS.filter((definition) =>
        `${definition.label} ${definition.description} ${definition.group}`
          .toLowerCase()
          .includes(normalizedQuery),
      )
    : KEYBINDING_DEFINITIONS

  const groups = KEYBINDING_GROUPS

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 p-3">
        <InputGroup className="flex-1">
          <InputGroupAddon>
            <Search data-icon="inline-start" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Search keyboard shortcuts"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search shortcuts…"
          />
        </InputGroup>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            resetAllKeybindings()
            setBindings(getResolvedKeybindings())
            setConflict(null)
          }}
        >
          <RotateCcw data-icon="inline-start" />
          Reset all
        </Button>
      </div>

      {conflict && (
        <Alert variant="destructive" className="mx-3 mb-2 w-auto">
          <AlertDescription>
            {conflict} Press another shortcut or Esc to cancel.
          </AlertDescription>
        </Alert>
      )}

      <ScrollArea className="h-[min(28rem,60vh)] min-h-0">
        <div className="flex flex-col gap-4 px-3 pb-4">
          {!filtered.length && <p className="py-8 text-center text-sm text-muted-foreground">No matching shortcuts</p>}
          {groups.map((group) => {
            const definitions = filtered.filter((definition) => definition.group === group)
            if (definitions.length === 0) return null
            return (
              <section key={group} className="flex flex-col gap-1">
                <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">{group}</h3>
                {definitions.map((definition) => {
                  const isRecording = recording === definition.command
                  return (
                    <div
                      key={definition.command}
                      className="flex min-h-12 flex-wrap items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent"
                    >
                      <div className="min-w-0 basis-full sm:flex-1">
                        <p className="text-sm">{definition.label}</p>
                        <p className="text-xs text-muted-foreground">
                          {definition.description}
                        </p>
                      </div>
                      <Button
                        variant={isRecording ? "secondary" : "outline"}
                        size="sm"
                        className="min-w-28 font-mono text-xs"
                        onClick={() => {
                          setConflict(null)
                          setRecording(isRecording ? null : definition.command)
                        }}
                        aria-label={`Change shortcut for ${definition.label}`}
                      >
                        {isRecording ? "Press keys…" : formatShortcut(bindings[definition.command])}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => {
                          resetKeybinding(definition.command)
                          setBindings(getResolvedKeybindings())
                          setConflict(null)
                        }}
                        aria-label={`Reset shortcut for ${definition.label}`}
                      >
                        <RotateCcw data-icon="inline-start" />
                      </Button>
                    </div>
                  )
                })}
              </section>
            )
          })}
        </div>
      </ScrollArea>
    </div>
  )
}
