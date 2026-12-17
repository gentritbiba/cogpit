/**
 * The Screen feature's contract between the server, the renderer and the
 * `cogpit-session screen` commands. The core speaks the same shapes on
 * `/v1/screen`; coordinates there are normalized to the display (0..1).
 */

/** Who may do what on this machine's screen, set by its administrator. */
export type ScreenMode = "off" | "view" | "control"

export type ScreenBackend = "x11" | "wlr" | "portal" | "macos" | "windows" | "fake"

export type ScreenPermissionState = "granted" | "denied" | "prompt" | "unsupported"

export type ScreenPermissionKind = "capture" | "input"

export interface ScreenDisplay {
  id: string
  name: string
  x: number
  y: number
  /** Pixel size of captured frames. */
  width: number
  height: number
  scale: number
  primary: boolean
}

/**
 * Someone watching or driving the screen right now. People count while their
 * `/__screen` socket is open. Every screenshot, wake, input and clipboard request
 * counts as an agent for 30 s: a screenshot, a wake or a clipboard read as watching
 * (`control: false`), input or a clipboard write as controlling (`control: true`).
 */
export interface ScreenPresence {
  kind: "person" | "agent"
  label: string
  /** The agent's Cogpit session, when it named one. */
  sessionId?: string
  /** The device the viewer connected from, when it came through the hub. */
  device?: string
  since: string
  control: boolean
}

/** The latest input an agent sent, or its wake of a display, for the panel's caption. */
export interface ScreenAgentActivity {
  /** Absent for a caller that named no session. */
  sessionId?: string
  summary: string
  at: string
  /** Where the input landed, for the panel's pointer ping: set for move, click, drag (its end) and scroll. */
  display?: string
  /** Normalized to `display`. */
  point?: ScreenPoint
}

/** What the core reports about the machine's screen (`GET /v1/screen/status`, the stream's hello). */
export interface ScreenCoreStatus {
  platform: string
  backend: ScreenBackend | null
  available: boolean
  /** Why the screen cannot be captured or driven, in words a person can act on. */
  reason?: string
  displays: ScreenDisplay[]
  permissions: Record<ScreenPermissionKind, ScreenPermissionState>
  clipboard: boolean
}

/** `GET /api/screen/status`: the core's view plus what the server decides and tracks. */
export interface ScreenStatus extends ScreenCoreStatus, ScreenHostState {}

export type ScreenButton = "left" | "right" | "middle" | "back" | "forward"

export interface ScreenPoint {
  x: number
  y: number
}

/** Input events. `x`/`y` are normalized to the display on `/__screen` and `/v1/screen`. */
export type ScreenInputEvent =
  | { type: "move"; x: number; y: number }
  | { type: "button"; button: ScreenButton; action: "down" | "up" }
  | { type: "scroll"; dx: number; dy: number }
  | { type: "key"; code: string; action: "down" | "up" }
  | { type: "text"; text: string }
  | { type: "click"; x: number; y: number; button?: ScreenButton; count?: number }
  | { type: "drag"; from: ScreenPoint; to: ScreenPoint; button?: ScreenButton }
  | { type: "press"; keys: string[] }

/** Header of a binary frame on `/__screen`; the JPEG follows it. */
export interface ScreenFrameHeader {
  type: "frame"
  seq: number
  display: string
  /** Encoded image size. */
  width: number
  height: number
  /** Display size in pixels. */
  sourceWidth: number
  sourceHeight: number
}

/** What the server decides and tracks about the screen, apart from what the core reports. */
export interface ScreenHostState {
  mode: ScreenMode
  presence: ScreenPresence[]
  agentActivity: ScreenAgentActivity | null
}

/**
 * Text messages a viewer receives on `/__screen`. The core sends `hello`,
 * `displays` and `error`; the server adds `state` when the mode, presence or
 * agent activity changes.
 */
export type ScreenServerMessage =
  | { type: "hello"; status: ScreenCoreStatus }
  | { type: "displays"; displays: ScreenDisplay[] }
  | { type: "error"; code: ScreenErrorCode; message: string }
  | { type: "state"; state: ScreenHostState }

/**
 * One event on `GET /api/screen/events`: an unnamed server-sent event (`data:` only,
 * so `EventSource` delivers it as `message`), sent on connect and on every change.
 * Heartbeats are SSE comments.
 */
export interface ScreenStateEvent {
  type: "state"
  state: ScreenHostState
}

/**
 * Posted by the server worker to the Electron main process (`process.parentPort`)
 * whenever the state changes, so the desktop indicator works with no window open.
 */
export interface ScreenStateMessage {
  type: "screen-state"
  state: ScreenHostState
}

export function isScreenStateMessage(message: unknown): message is ScreenStateMessage {
  if (typeof message !== "object" || message === null) return false
  const candidate = message as Partial<ScreenStateMessage>
  return candidate.type === "screen-state" && typeof candidate.state === "object" && candidate.state !== null
}

/** Sent by the Electron main process to the server worker when the person presses Stop on the indicator. */
export interface ScreenStopMessage {
  type: "screen-stop"
}

export function isScreenStopMessage(message: unknown): message is ScreenStopMessage {
  return typeof message === "object" && message !== null && (message as Partial<ScreenStopMessage>).type === "screen-stop"
}

/**
 * Label-only header naming who acts on a device's screen through the hub:
 * JSON `{ "sessionId"?: string, "device"?: string, "name"?: string }`, where
 * `name` is the session's title on the calling machine. Never used for authorization.
 */
export const SCREEN_ACTOR_HEADER = "x-cogpit-screen-actor"

/** Text messages a viewer sends on `/__screen`. */
export type ScreenClientMessage =
  | { type: "ack"; seq: number }
  | { type: "configure"; display?: string; maxWidth?: number; maxHeight?: number; quality?: number; fps?: number }
  | { type: "input"; events: ScreenInputEvent[] }

export type ScreenErrorCode =
  | "SCREEN_DISABLED"
  | "SCREEN_VIEW_ONLY"
  | "SCREEN_SETTINGS_LOCAL_ONLY"
  | "SCREEN_UNAVAILABLE"
  | "SCREEN_PERMISSION"
  | "SCREEN_DISPLAY_NOT_FOUND"
  | "SCREEN_LOCKED"
  /** The display is switched off to save power; `POST /api/screen/wake` turns it on. */
  | "SCREEN_DISPLAY_ASLEEP"
  /**
   * The person at that computer stopped the capture with the system's own control
   * (the macOS menu-bar indicator, a desktop's "stop sharing"). The server treats it
   * like Stop: sharing turns off and every viewer is disconnected.
   */
  | "SCREEN_STOPPED"
  | "SCREEN_UNSUPPORTED"
  | "FORBIDDEN"
  | "INVALID_REQUEST"
