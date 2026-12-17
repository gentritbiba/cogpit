import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { toast, type ExternalToast } from "sonner"
import { useDeviceId, useDeviceScopedKey, useMachines } from "@/contexts/DevicePaneContext"
import { useLocalStorage } from "@/hooks/useLocalStorage"
import { usePageShown } from "@/hooks/usePageShown"
import { useScreenEvents } from "@/hooks/useScreenEvents"
import { useScreenSocket } from "@/hooks/useScreenSocket"
import { useScreenStatus } from "@/hooks/useScreenStatus"
import { isRemoteClient } from "@/lib/auth"
import { LOCAL_DEVICE_ID } from "@/lib/device"
import { readRemoteClipboard, requestScreenPermission, setScreenMode, wakeScreenDisplay } from "@/lib/screenApi"
import { shownDeviceTheme, subscribeDeviceThemes } from "@/lib/deviceThemes"
import { themeMode } from "@/lib/themes"
import { copyToClipboard } from "@/lib/utils"
import { Toaster } from "@/components/ui/sonner"
import type { WorkspacePanelProps } from "@/plugin-api"
import { AgentCaption, type AgentCaptionContent } from "@/components/BrowserPanel/AgentCaption"
import { ProblemStrip } from "@/components/BrowserPanel/ProblemStrip"
import { ScreenShareBanner } from "@/components/ScreenShareBanner"
import type { ScreenAgentActivity, ScreenDisplay, ScreenMode, ScreenPermissionKind } from "../../../shared/screen/types"
import {
  permissionMissing,
  ScreenAsleep,
  ScreenConnectionLost,
  ScreenForbidden,
  ScreenLoading,
  ScreenPermissionMissing,
  ScreenSharingOff,
  ScreenTooOld,
  ScreenUnavailable,
} from "./ScreenEmptyState"
import { streamBounds, type ScreenScale } from "./screenInput"
import { ScreenPresenceRow } from "./ScreenPresenceRow"
import { ScreenToolbar } from "./ScreenToolbar"
import { ScreenViewport } from "./ScreenViewport"

/**
 * The Screen panel: the pane's machine's screen, streamed over `/__screen`,
 * watched or driven by hand. The status call says whether there is a screen to
 * show at all; the machine's state events say who may use it and who does; the
 * socket carries the picture and the input.
 */

const SCALE_KEY = "screen-panel-scale"
const DISPLAY_KEY = "screen-panel-display"
/** Lost this many connections in a row: say so instead of hoping quietly. */
const GIVE_UP_AFTER = 3
/** An agent action older than this is history, not something happening on screen. */
const CAPTION_FRESH_MS = 10_000
/** How long after a status read to read it again while a permission is missing or the screen is unavailable. */
const RECHECK_MS = 3_000
const PANEL_UNMEASURED = { width: 0, height: 0, dpr: 1 }
/** Below this width (CSS px) the toolbar keeps size, clipboard and full screen in a menu. */
const NARROW_PANEL = 448

function pickDisplay(displays: ScreenDisplay[], wanted: string | null): ScreenDisplay | null {
  return displays.find((display) => display.id === wanted)
    ?? displays.find((display) => display.primary)
    ?? displays[0]
    ?? null
}

function freshActivity(activity: ScreenAgentActivity | null): ScreenAgentActivity | null {
  return activity && Date.now() - Date.parse(activity.at) <= CAPTION_FRESH_MS ? activity : null
}

function agentCaption(activity: ScreenAgentActivity | null): AgentCaptionContent | null {
  return activity && { stamp: `${activity.sessionId ?? ""}:${activity.at}`, text: activity.summary }
}

/** The Keyboard Lock API (Chromium, Electron), missing from TypeScript's DOM types. */
interface KeyboardLock {
  lock(codes?: string[]): Promise<void>
  unlock(): void
}

const FULL_SCREEN_TOASTER = "screen-full-screen"

/** A panel that fills the display hides the app's toasts, so its own go to a toaster inside it. */
function toastPlace(root: HTMLElement | null): ExternalToast | undefined {
  return root !== null && document.fullscreenElement === root ? { toasterId: FULL_SCREEN_TOASTER } : undefined
}

function FullScreenToaster() {
  const deviceId = useDeviceId()
  const theme = useSyncExternalStore(subscribeDeviceThemes, () => shownDeviceTheme(deviceId))
  return <Toaster id={FULL_SCREEN_TOASTER} theme={themeMode(theme)} position="bottom-right" closeButton visibleToasts={3} />
}

/** Only an input with a place, on the display on show. */
function agentPing(activity: ScreenAgentActivity | null, displayId: string | undefined) {
  if (!activity?.point || (activity.display !== undefined && activity.display !== displayId)) return null
  return { stamp: `${activity.sessionId ?? ""}:${activity.at}`, x: activity.point.x, y: activity.point.y }
}

export function ScreenPanel({ active, closePanel }: WorkspacePanelProps) {
  const deviceId = useDeviceId()
  const local = deviceId === LOCAL_DEVICE_ID
  const sameMachine = local && !isRemoteClient()
  // A grant happens on that computer (a dialog, System Settings, a prompt), and a screen can come back; nothing here hears of either.
  const [rechecking, setRechecking] = useState(false)
  const { state, refresh } = useScreenStatus(deviceId, active, rechecking ? RECHECK_MS : null)
  const status = state.kind === "ready" ? state.status : null
  const events = useScreenEvents(deviceId, active && status !== null)

  const [scale, setScale] = useLocalStorage<ScreenScale>(useDeviceScopedKey(SCALE_KEY), "fit")
  const [wantedDisplay, setWantedDisplay] = useLocalStorage<string | null>(useDeviceScopedKey(DISPLAY_KEY), null)
  const [wantsControl, setWantsControl] = useState(false)
  const [panelSize, setPanelSize] = useState(PANEL_UNMEASURED)
  const [dismissed, setDismissed] = useState<string | null>(null)
  /** The panel's root while it fills the display. */
  const [fullscreenRoot, setFullscreenRoot] = useState<HTMLElement | null>(null)
  const fullscreen = fullscreenRoot !== null
  const pageShown = usePageShown()
  const rootRef = useRef<HTMLDivElement>(null)

  const mode: ScreenMode = events?.mode ?? status?.mode ?? "off"
  const captureMissing = permissionMissing(status?.permissions.capture)
  const streaming = active && pageShown && status !== null && status.available && mode !== "off" && !captureMissing
  const socket = useScreenSocket(streaming ? deviceId : null)

  // Ended by the person at that computer: said until sharing is on again there, and never reconnected meanwhile.
  const [stopped, setStopped] = useState(false)
  if (socket.status === "stopped" && !stopped) setStopped(true)
  if (stopped && socket.status !== "stopped" && mode !== "off") setStopped(false)
  const machineName = useMachines().find((machine) => machine.id === deviceId)?.name
  const machine = sameMachine ? "this computer" : machineName ?? "that computer"

  const host = events ?? socket.hostState ?? status
  const core = socket.hello ?? status
  const mac = core?.backend === "macos"
  const displays = socket.displays.length > 0 ? socket.displays : status?.displays ?? []
  const display = pickDisplay(displays, wantedDisplay)
  const canControl = mode === "control"
  const control = canControl && wantsControl
  // From the status, not the hello: the status is read again while a permission is missing.
  const inputState = status?.permissions.input
  const inputMissing = control && permissionMissing(inputState)
  const waiting = active && status !== null && (!status.available || (mode !== "off" && (captureMissing || inputMissing)))
  if (waiting !== rechecking) setRechecking(waiting)

  const { send, input, hello, retry: reconnect, reconnect: freshSocket } = socket
  const connected = socket.status === "connected"
  // Input is aimed at the picture, so it waits for one from this connection of the display chosen.
  const aimed = connected && socket.frame !== null && socket.frame.connection === socket.connection
    && socket.frame.header.display === display?.id
  const bounds = streamBounds(scale, panelSize, display)
  const maxWidth = bounds?.maxWidth
  const maxHeight = bounds?.maxHeight
  const displayId = display?.id
  // Each connection starts from the core's defaults, so a new hello is asked again too.
  useEffect(() => {
    if (!connected || !hello || maxWidth === undefined || maxHeight === undefined) return
    send({ type: "configure", ...(displayId ? { display: displayId } : {}), maxWidth, maxHeight })
  }, [connected, hello, displayId, maxWidth, maxHeight, send])

  useEffect(() => {
    const onChange = () => {
      const root = rootRef.current
      setFullscreenRoot(root !== null && document.fullscreenElement === root ? root : null)
    }
    document.addEventListener("fullscreenchange", onChange)
    return () => document.removeEventListener("fullscreenchange", onChange)
  }, [])

  // Full screen gives Escape to the browser; where it offers a keyboard lock, Escape stays with the screen (hold it to leave).
  useEffect(() => {
    const keyboard = (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard
    if (!fullscreen || !control || !keyboard) return
    keyboard.lock(["Escape"]).catch(() => {})
    return () => keyboard.unlock()
  }, [fullscreen, control])

  const handleSize = useCallback((width: number, height: number, dpr: number) => setPanelSize({ width, height, dpr }), [])
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void rootRef.current?.requestFullscreen()
  }, [])
  const sendKeys = useCallback((keys: string[]) => {
    if (aimed) input([{ type: "press", keys }])
  }, [aimed, input])
  const copyClipboard = useCallback(() => {
    void readRemoteClipboard(deviceId).then(async (result) => {
      if (!result.ok) toast.error(`Could not read the screen's clipboard: ${result.error}`, toastPlace(rootRef.current))
      else if (result.value.text === null) toast.info("The screen's clipboard holds no text", toastPlace(rootRef.current))
      else if (await copyToClipboard(result.value.text)) toast.success("Copied the screen's clipboard", toastPlace(rootRef.current))
    })
  }, [deviceId])
  const turnOn = useCallback(async (next: Exclude<ScreenMode, "off">) => {
    const result = await setScreenMode(deviceId, next)
    if (!result.ok) return result.error
    refresh()
    return null
  }, [deviceId, refresh])
  const requestPermission = useCallback(async (kind: ScreenPermissionKind) => {
    const result = await requestScreenPermission(deviceId, kind)
    if (!result.ok) toast.error(result.error, toastPlace(rootRef.current))
    refresh()
  }, [deviceId, refresh])
  const notice = useCallback((message: string) => {
    toast.info(message, toastPlace(rootRef.current))
  }, [])
  const retry = useCallback(() => {
    reconnect()
    refresh()
  }, [reconnect, refresh])
  // The stream of a display that was asleep may have ended, so the picture comes back on a new one.
  const wake = useCallback(async () => {
    const result = await wakeScreenDisplay(deviceId, displayId)
    if (!result.ok) return result.error
    freshSocket()
    return null
  }, [deviceId, displayId, freshSocket])

  const activity = useMemo(() => freshActivity(host?.agentActivity ?? null), [host?.agentActivity])
  const caption = useMemo(() => agentCaption(activity), [activity])
  const shownDisplay = socket.frame?.header.display
  const ping = useMemo(() => (aimed ? agentPing(activity, shownDisplay) : null), [aimed, activity, shownDisplay])
  const failure = socket.error?.message ?? null
  const lost = streaming && socket.status === "disconnected" && socket.failures >= GIVE_UP_AFTER
  // Only about the display on show, which is the one Wake display wakes.
  const asleepDisplay = socket.error?.display ?? displays.find((candidate) => candidate.primary)?.id
  const asleep = !lost && socket.error?.code === "SCREEN_DISPLAY_ASLEEP" && asleepDisplay === displayId ? socket.error.message : null
  const problem = failure !== null && failure !== dismissed && socket.error?.code !== "SCREEN_DISPLAY_ASLEEP" ? failure : null
  const reconnecting = streaming && !lost && socket.frame !== null && socket.status !== "connected"

  function body() {
    switch (state.kind) {
      case "loading": return <ScreenLoading />
      case "too-old": return <ScreenTooOld />
      case "forbidden": return <ScreenForbidden />
      case "failed": return <ScreenConnectionLost message={state.error} onRetry={refresh} />
    }
    const ready = state.status
    // The socket's hello is the newer word: a screen can go away after the status was read.
    const reported = socket.hello ?? ready
    if (!reported.available) return <ScreenUnavailable reason={reported.reason} onRetry={retry} />
    if (stopped) {
      return <ScreenSharingOff local={local} machine={machine} onTurnOn={turnOn} stopped onCheckAgain={retry} />
    }
    if (mode === "off") return <ScreenSharingOff local={local} machine={machine} onTurnOn={turnOn} />
    if (captureMissing) {
      return (
        <ScreenPermissionMissing
          kind="capture"
          state={ready.permissions.capture}
          reason={ready.reason}
          mac={mac}
          sameMachine={sameMachine}
          onRequest={requestPermission}
        />
      )
    }
    return (
      <ScreenViewport
        className="flex-1"
        frame={socket.frame}
        control={control}
        paused={!aimed}
        scale={scale}
        input={input}
        onSizeChange={handleSize}
        ping={ping}
        onNotice={notice}
      >
        {!socket.frame && <div className="absolute inset-0 flex"><ScreenLoading label="Connecting to the screen…" /></div>}
        {reconnecting && (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-2">
            <span role="status" className="rounded-full bg-popover px-2.5 py-0.5 text-[11px] text-muted-foreground shadow-xs">Reconnecting…</span>
          </div>
        )}
        <AgentCaption caption={caption} />
        {asleep !== null && <div className="absolute inset-0 flex bg-background"><ScreenAsleep message={asleep} onWake={wake} /></div>}
        {/* Over the screen rather than instead of it: the viewport keeps the last picture it owns. */}
        {lost && <div className="absolute inset-0 flex bg-background"><ScreenConnectionLost message={failure} onRetry={retry} /></div>}
      </ScreenViewport>
    )
  }

  const live = streaming && !lost && !stopped && socket.hello?.available !== false
  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col bg-background">
      <ScreenToolbar
        live={live}
        displays={displays}
        display={display?.id ?? null}
        onDisplay={setWantedDisplay}
        scale={scale}
        onScale={setScale}
        canControl={canControl}
        control={control}
        onControl={setWantsControl}
        onSendKeys={sendKeys}
        keysReady={aimed}
        onCopyClipboard={control && core?.clipboard ? copyClipboard : undefined}
        fullscreenRoot={fullscreenRoot}
        onFullscreen={toggleFullscreen}
        narrow={panelSize.width > 0 && panelSize.width < NARROW_PANEL}
        onClose={closePanel}
      />
      {live && host && <ScreenPresenceRow presence={host.presence} />}
      {live && inputMissing && inputState && (
        <ScreenPermissionMissing
          compact
          kind="input"
          state={inputState}
          reason={status?.reason}
          mac={mac}
          sameMachine={sameMachine}
          onRequest={requestPermission}
        />
      )}
      {live && problem && <ProblemStrip message={problem} onDismiss={() => setDismissed(failure)} />}
      {/* Full screen covers the window's own banner, and with it Stop. */}
      {fullscreen && <ScreenShareBanner />}
      {fullscreen && <FullScreenToaster />}
      <div className="relative flex min-h-0 flex-1 flex-col">{body()}</div>
    </div>
  )
}
