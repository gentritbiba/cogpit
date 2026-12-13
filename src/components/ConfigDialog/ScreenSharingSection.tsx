import { useEffect, useId, useState } from "react"
import { ScreenShare } from "lucide-react"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"
import { Field, FieldDescription } from "@/components/ui/field"
import { ChoiceCards, type Choice } from "@/components/shared/ChoiceCards"
import { useScreenEvents } from "@/hooks/useScreenEvents"
import { LOCAL_DEVICE_ID } from "@/lib/device"
import { fetchScreenStatus, setScreenMode } from "@/lib/screenApi"
import type { ScreenHostState, ScreenMode } from "../../../shared/screen/types"
import { SectionTrigger } from "./SectionTrigger"

const CHOICES: readonly Choice<ScreenMode>[] = [
  { value: "off", title: "Off", description: "Nobody can see or use this computer’s screen through Cogpit." },
  { value: "view", title: "View only", description: "You, and agents you start, can see the screen from here or your other devices." },
  { value: "control", title: "View and control", description: "They can also move the mouse and type. A banner with Stop shows whenever someone does." },
]

const SUMMARY: Record<ScreenMode, string> = { off: "Off", view: "View only", control: "View and control" }

type Load = { kind: "loading" } | { kind: "missing" } | { kind: "ready"; mode: ScreenMode }

/**
 * Who may see and drive this computer's screen. It saves on choice, apart from
 * the dialog's Save, and only for this machine: the server refuses a change
 * that comes through another one, so the caller hides it on remote devices.
 */
export function ScreenSharingSection() {
  const labelId = useId()
  const [open, setOpen] = useState(false)
  const [load, setLoad] = useState<Load>({ kind: "loading" })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The mode can change while the dialog is open (Stop on the banner, the system's own stop).
  // The newest one is applied once nothing of ours is in flight, so neither a read nor a save hides it.
  const live = useScreenEvents(LOCAL_DEVICE_ID)
  const [applied, setApplied] = useState<ScreenHostState | null>(null)
  if (live && live !== applied && load.kind === "ready" && !saving) {
    setApplied(live)
    if (live.mode !== load.mode) setLoad({ kind: "ready", mode: live.mode })
  }

  useEffect(() => {
    let current = true
    void fetchScreenStatus(LOCAL_DEVICE_ID).then((result) => {
      if (!current) return
      setLoad(result.ok ? { kind: "ready", mode: result.value.mode } : { kind: "missing" })
    })
    return () => {
      current = false
    }
  }, [])

  if (load.kind !== "ready") return null

  async function choose(mode: ScreenMode): Promise<void> {
    const previous = load.kind === "ready" ? load.mode : "off"
    setLoad({ kind: "ready", mode })
    setSaving(true)
    setError(null)
    const result = await setScreenMode(LOCAL_DEVICE_ID, mode)
    setSaving(false)
    if (result.ok) return
    setLoad({ kind: "ready", mode: previous })
    setError(result.error)
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-2">
      <SectionTrigger icon={ScreenShare} title="Screen sharing" summary={SUMMARY[load.mode]} open={open} />
      <CollapsibleContent>
        <Field>
          <FieldDescription id={labelId}>
            Lets the Screen panel, and agents through <code>cogpit-session screen</code>, see this computer&rsquo;s
            screen. It is consent, not a sandbox: programs already running as you could do this anyway.
          </FieldDescription>
          <ChoiceCards
            aria-labelledby={labelId}
            value={load.mode}
            onChange={(mode) => void choose(mode)}
            choices={CHOICES}
            disabled={saving}
          />
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </Field>
      </CollapsibleContent>
    </Collapsible>
  )
}
