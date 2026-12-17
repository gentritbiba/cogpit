import { useState, type ReactNode } from "react"
import { ArrowUpCircle, Eye, Lock, MonitorOff, MonitorSmartphone, Moon, MousePointer2, RefreshCw, ShieldAlert, Sun, Unplug } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/Spinner"
import type { ScreenMode, ScreenPermissionKind, ScreenPermissionState } from "../../../shared/screen/types"
import { MAC_PRIVACY_PANES } from "../../../shared/screen/systemSettings"

/**
 * Everything the panel shows instead of a screen. Each one says what happens
 * next and, where the caller can do it, offers it.
 */

function State({ icon, title, children, actions }: {
  icon: ReactNode
  title: string
  children: ReactNode
  actions?: ReactNode
}) {
  return (
    <Empty className="size-full">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
      {actions && <EmptyContent>{actions}</EmptyContent>}
    </Empty>
  )
}

export function ScreenLoading({ label = "Checking the screen…" }: { label?: string }) {
  return (
    <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Spinner />
      {label}
    </div>
  )
}

export function ScreenTooOld() {
  return (
    <State icon={<ArrowUpCircle />} title="This machine needs an update">
      It runs a Cogpit from before screen sharing. Update Cogpit there, then open this panel again.
    </State>
  )
}

export function ScreenForbidden() {
  return (
    <State icon={<Lock />} title="Only the administrator can use this screen">
      Seeing and controlling this machine&rsquo;s screen is limited to its administrator. Ask them if you need it.
    </State>
  )
}

const TURN_ON: Array<{ mode: Exclude<ScreenMode, "off">; label: string; icon: ReactNode }> = [
  { mode: "view", label: "View only", icon: <Eye data-icon="inline-start" /> },
  { mode: "control", label: "View and control", icon: <MousePointer2 data-icon="inline-start" /> },
]

/**
 * Sharing is off. Only someone at the machine itself may turn it on, so a
 * remote machine gets directions instead of buttons. `stoppedOn` names the
 * computer whose person ended it from the system's own control.
 */
export function ScreenSharingOff({ local, machine, onTurnOn, stopped = false, onCheckAgain }: {
  local: boolean
  /** The machine whose screen it is, as the person knows it: its name, or "this computer". */
  machine: string
  onTurnOn: (mode: Exclude<ScreenMode, "off">) => Promise<string | null>
  /** The person at that machine ended it. */
  stopped?: boolean
  /** Look again, for a stop that may since have been undone over there. */
  onCheckAgain?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function turnOn(mode: Exclude<ScreenMode, "off">): Promise<void> {
    setBusy(true)
    setError(await onTurnOn(mode))
    setBusy(false)
  }

  const title = stopped ? `Sharing was stopped on ${machine}` : local ? "Screen sharing is off" : `Screen sharing is off on ${machine}`
  if (!local) {
    return (
      <State
        icon={<MonitorOff />}
        title={title}
        actions={onCheckAgain && <Button variant="outline" size="sm" onClick={onCheckAgain}><RefreshCw data-icon="inline-start" />Check again</Button>}
      >
        {stopped ? "The person at that computer ended it. " : ""}
        It can only be turned on there: open Cogpit on that machine, then Settings → Sharing → Screen sharing.
      </State>
    )
  }
  return (
    <State
      icon={<MonitorOff />}
      title={title}
      actions={<>
        <div className="flex flex-wrap justify-center gap-2">
          {TURN_ON.map((option) => (
            <Button key={option.mode} variant="outline" size="sm" disabled={busy} onClick={() => void turnOn(option.mode)}>
              {option.icon}
              {option.label}
            </Button>
          ))}
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </>}
    >
      {stopped ? "It was ended from the system's own control, so sharing is off. " : ""}
      Let this panel, and agents you start, see this machine&rsquo;s screen — or also use its mouse and keyboard.
      You can turn it off here or in Settings at any time.
    </State>
  )
}

const PERMISSION_NAME: Record<ScreenPermissionKind, { mac: string; other: string; purpose: string }> = {
  capture: { mac: "Screen Recording", other: "screen capture", purpose: "see the screen" },
  input: { mac: "Accessibility", other: "input control", purpose: "use the mouse and keyboard" },
}

/** The platform asks for this permission and has not been given it. */
export function permissionMissing(state: ScreenPermissionState | undefined): boolean {
  return state === "denied" || state === "prompt"
}

/**
 * A permission the OS has not granted, explained in the computer's own words
 * when it gives them. On a Mac the panel can open the pane that grants it, but
 * only when this browser runs on that Mac.
 */
export function ScreenPermissionMissing({ kind, state, reason, mac, sameMachine, onRequest, compact = false }: {
  kind: ScreenPermissionKind
  state: ScreenPermissionState
  /** The computer's own explanation (`ScreenCoreStatus.reason`). */
  reason?: string
  /** The screen is a Mac's. */
  mac: boolean
  /** This browser runs on the machine whose screen it is. */
  sameMachine: boolean
  onRequest: (kind: ScreenPermissionKind) => Promise<void>
  /** A strip above the screen rather than a whole panel. */
  compact?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const name = mac ? PERMISSION_NAME[kind].mac : PERMISSION_NAME[kind].other
  const denied = state === "denied"

  async function request(): Promise<void> {
    setBusy(true)
    await onRequest(kind)
    setBusy(false)
  }

  const actions = (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button variant="outline" size={compact ? "xs" : "sm"} disabled={busy} onClick={() => void request()}>
        {busy ? <Spinner data-icon="inline-start" /> : <ShieldAlert data-icon="inline-start" />}
        Ask for {name}
      </Button>
      {mac && sameMachine && (
        <Button variant="ghost" size={compact ? "xs" : "sm"} onClick={() => window.open(MAC_PRIVACY_PANES[kind])}>
          Open System Settings
        </Button>
      )}
    </div>
  )
  const explanation = reason ? reason : mac
    ? `Cogpit needs ${name} permission to ${PERMISSION_NAME[kind].purpose}. ${denied ? "Turn Cogpit on in System Settings → Privacy & Security → " + name + ". " : ""}After a Cogpit update macOS can drop it while the switch still shows on: remove Cogpit from the list and add it again.`
    : `Cogpit needs ${name} permission to ${PERMISSION_NAME[kind].purpose}. ${denied ? "It was refused; asking again shows the system prompt on that machine." : "The system asks someone at that machine to allow it."}`

  if (compact) {
    return (
      <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
        <ShieldAlert aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">{explanation}</span>
        {actions}
      </div>
    )
  }
  return (
    <State icon={<ShieldAlert />} title={`${name} permission needed`} actions={actions}>
      {explanation}
    </State>
  )
}

export function ScreenUnavailable({ reason, onRetry }: { reason: string | undefined; onRetry: () => void }) {
  return (
    <State
      icon={<MonitorSmartphone />}
      title="This screen can’t be shared"
      actions={<Button variant="outline" size="sm" onClick={onRetry}><RefreshCw data-icon="inline-start" />Check again</Button>}
    >
      {reason ?? "Cogpit found no screen it can capture on this machine."}
    </State>
  )
}

/**
 * The display is switched off to save power. Waking it only turns it on, so
 * anyone who may watch can: `onWake` answers an error to show, or null.
 */
export function ScreenAsleep({ message, onWake }: { message: string; onWake: () => Promise<string | null> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function wake(): Promise<void> {
    setBusy(true)
    setError(await onWake())
    setBusy(false)
  }

  return (
    <State
      icon={<Moon />}
      title="The display is asleep"
      actions={<>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void wake()}>
          {busy ? <Spinner data-icon="inline-start" /> : <Sun data-icon="inline-start" />}
          Wake display
        </Button>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </>}
    >
      {message} Waking it turns the screen on; it clicks and types nothing.
    </State>
  )
}

export function ScreenConnectionLost({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <State
      icon={<Unplug />}
      title="Lost the connection to the screen"
      actions={<Button variant="outline" size="sm" onClick={onRetry}><RefreshCw data-icon="inline-start" />Try again</Button>}
    >
      {message ?? "Cogpit keeps trying in the background."}
    </State>
  )
}
