import type { IncomingHttpHeaders, IncomingMessage } from "node:http"

import { HUB_FORWARDED_HEADER } from "../../shared/contracts/hub"
import {
  type ScreenCoreStatus,
  type ScreenDisplay,
  type ScreenErrorCode,
  type ScreenInputEvent,
  type ScreenMode,
  type ScreenPoint,
  type ScreenStatus,
} from "../../shared/screen/types"
import { hasSameOrigin } from "../security"
import { CoreTimeoutError, screenCoreRequest, screenCoreTurn, type CoreAnswer } from "./core"
import { retryUnsavedRevocation, screenMode, sharingGeneration, unsavedScreenSetting } from "./settings"
import type { ScreenCaller } from "./caller"
import { noteAgent, noteScreenBackend, screenAdmission, screenHostState, setScreenMode, type AgentInput, type ScreenAdmission } from "./state"

/** A refusal or failure with the status and code the routes answer and the CLI explains. */
export class ScreenRefusal extends Error {
  constructor(readonly status: number, readonly code: ScreenErrorCode | string, message: string) {
    super(message)
    this.name = "ScreenRefusal"
  }
}

export const SCREEN_DISABLED_MESSAGE = "Screen sharing is off on this computer. A person at it can turn it on in Settings → Sharing → Screen sharing."
export const SCREEN_VIEW_ONLY_MESSAGE = "Screen sharing on this computer is view only. A person at it can allow control in Settings → Sharing → Screen sharing."

/**
 * Refuse unless `mode` (this computer's, or what a device reported) allows
 * `needed`: `view` covers screenshots and the stream, `control` input and the clipboard.
 */
export function requireScreenMode(needed: Exclude<ScreenMode, "off">, mode: ScreenMode = screenMode()): void {
  if (mode === "off") throw new ScreenRefusal(403, "SCREEN_DISABLED", SCREEN_DISABLED_MESSAGE)
  if (needed === "control" && mode !== "control") throw new ScreenRefusal(403, "SCREEN_VIEW_ONLY", SCREEN_VIEW_ONLY_MESSAGE)
}

/**
 * Whether the request comes from a person at this computer or signed in to it
 * directly: a same-origin browser request, which a hub never forwards (it
 * strips the Origin, and marks what it sends), with no machine client's bearer
 * token, which is what a hub signs in with.
 */
export function isDirectScreenRequest(req: IncomingMessage): boolean {
  if (req.headers[HUB_FORWARDED_HEADER] !== undefined) return false
  if (req.headers.authorization?.startsWith("Bearer ")) return false
  return hasSameOrigin(req)
}

// ── Core answers ────────────────────────────────────────────────────────────

let lastDisplays: ScreenDisplay[] = []

function coreError(answer: CoreAnswer): ScreenRefusal {
  let parsed: { error?: unknown; code?: unknown } = {}
  try {
    parsed = JSON.parse(answer.body.toString("utf-8")) as typeof parsed
  } catch {
    // Not JSON; answered below by status.
  }
  if (answer.status === 404 && typeof parsed.code !== "string") {
    return new ScreenRefusal(501, "SCREEN_UNSUPPORTED", "This Cogpit's core has no screen support; update Cogpit")
  }
  return new ScreenRefusal(
    answer.status,
    typeof parsed.code === "string" ? parsed.code : "SCREEN_UNAVAILABLE",
    typeof parsed.error === "string" ? parsed.error : `Cogpit core answered ${answer.status}`,
  )
}

const CORE_TIMEOUT_MESSAGE = "The screen did not answer in time, and what was asked may still be running. Take a screenshot to see where it stands before trying again."

type Needed = Exclude<ScreenMode, "off">

/** Why a call let in under `admitted` may no longer act or answer: sharing went off since, or control was taken away. */
function admissionLost(admitted: ScreenAdmission, needed: Needed): "SCREEN_DISABLED" | "SCREEN_VIEW_ONLY" | null {
  if (screenMode() === "off" || admitted.generation !== sharingGeneration()) return "SCREEN_DISABLED"
  if (needed === "control" && (screenMode() !== "control" || admitted.controlDrops !== screenAdmission().controlDrops)) return "SCREEN_VIEW_ONLY"
  return null
}

/** Refuse a call that may no longer reach the screen: nothing of it has been done. */
function refuseIfLost(admitted: ScreenAdmission, needed: Needed): void {
  const lost = admissionLost(admitted, needed)
  if (lost === "SCREEN_DISABLED") throw new ScreenRefusal(403, lost, "Screen sharing was turned off before this reached the screen, so nothing was done.")
  if (lost) throw new ScreenRefusal(403, lost, "Control of the screen was taken away before this reached it, so nothing was done.")
}

/**
 * For a call the server forwards rather than makes itself: wait until the core
 * could take it (it is up, and every release before it answered), then refuse
 * it unless what it was let in under still holds. Nothing may wait between
 * this and the forward.
 */
export async function whenScreenCallMayGo(admitted: ScreenAdmission, needed: Needed): Promise<void> {
  try {
    await screenCoreTurn()
  } catch (error) {
    throw new ScreenRefusal(503, "SCREEN_UNAVAILABLE", `Cogpit core is not running: ${error instanceof Error ? error.message : String(error)}`)
  }
  refuseIfLost(admitted, needed)
}

/** What a call was let in under, checked again as it goes out, when `sent` runs. */
interface AdmittedCall {
  admitted: ScreenAdmission
  needed: Needed
  sent?: () => void
}

/**
 * A call to the core. One `admitted` under a mode goes out only if that still
 * holds once the core is ready for it; a `SCREEN_STOPPED` answer ends the
 * sharing session the call began in.
 */
async function core(method: string, path: string | (() => string), body?: unknown, call?: AdmittedCall): Promise<CoreAnswer> {
  const resolve = call
    ? () => {
      refuseIfLost(call.admitted, call.needed)
      call.sent?.()
      return typeof path === "string" ? path : path()
    }
    : path
  const admitted = call?.admitted.generation ?? sharingGeneration()
  let answer: CoreAnswer
  try {
    answer = await screenCoreRequest(method, resolve, body)
  } catch (error) {
    if (error instanceof ScreenRefusal) throw error
    if (error instanceof CoreTimeoutError) throw new ScreenRefusal(504, "SCREEN_UNAVAILABLE", CORE_TIMEOUT_MESSAGE)
    throw new ScreenRefusal(503, "SCREEN_UNAVAILABLE", `Cogpit core is not running: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (answer.status >= 400) {
    const refusal = coreError(answer)
    if (refusal.code === "SCREEN_STOPPED") {
      // A failed save is logged where it happens; the caller still gets the core's answer.
      await screenStoppedBySystem(admitted, refusal.message).catch(() => undefined)
    }
    throw refusal
  }
  return answer
}

function unavailableStatus(reason: string): ScreenCoreStatus {
  return {
    platform: process.platform,
    backend: null,
    available: false,
    reason,
    displays: [],
    permissions: { capture: "unsupported", input: "unsupported" },
    clipboard: false,
  }
}

/** Remember what a core status says, for telemetry and for where agent input lands. */
export function noteCoreStatus(status: ScreenCoreStatus): void {
  noteScreenBackend(status.backend)
  if (Array.isArray(status.displays)) lastDisplays = status.displays
}

/**
 * While sharing is on, the displays as requests find them (`live`), which may
 * bring back the platform's capture session; while it is off, only what the
 * core already knows, so nothing is started.
 */
async function screenCoreStatus(): Promise<ScreenCoreStatus> {
  try {
    // Decided as the request goes out, so one that waited for the core asks for what is allowed then.
    const path = () => (screenMode() === "off" ? "/status" : "/status?live=1")
    const status = JSON.parse((await core("GET", path)).body.toString("utf-8")) as ScreenCoreStatus
    noteCoreStatus(status)
    return status
  } catch (error) {
    if (error instanceof ScreenRefusal) return unavailableStatus(error.message)
    return unavailableStatus("Cogpit core sent a status it could not read")
  }
}

/** Why a restart might not keep the mode in effect: saving it failed. */
function unsavedReason(): string | null {
  const unsaved = unsavedScreenSetting()
  if (!unsaved) return null
  return `Screen sharing is ${unsaved === "off" ? "off" : "view only"} on this computer, but that is not saved yet, so a restart may bring back the earlier setting. If this stays, check that Cogpit can write to its data folder.`
}

/** `GET /api/screen/status`: the core's view plus the mode, presence and agent activity. */
export async function screenStatus(): Promise<ScreenStatus> {
  const status = await screenCoreStatus()
  const unsaved = unsavedReason()
  return {
    ...status,
    ...(unsaved ? { reason: status.reason ? `${status.reason} ${unsaved}` : unsaved } : {}),
    ...screenHostState(),
  }
}

// ── Input ───────────────────────────────────────────────────────────────────

const MAX_EVENTS = 200
const MAX_TEXT = 10_000
const EVENT_TYPES = new Set(["move", "button", "scroll", "key", "text", "click", "drag", "press"])

export interface ScreenInputRequest {
  display?: string
  events: ScreenInputEvent[]
}

/** The shape checks the server owns; the core validates every field again. */
export function parseScreenInput(body: unknown): ScreenInputRequest {
  const value = body as { display?: unknown; events?: unknown } | null
  const events = value?.events
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS) {
    throw new ScreenRefusal(400, "INVALID_REQUEST", `events must be a list of 1 to ${MAX_EVENTS} input events`)
  }
  for (const event of events) {
    const type = (event as { type?: unknown } | null)?.type
    if (typeof type !== "string" || !EVENT_TYPES.has(type)) throw new ScreenRefusal(400, "INVALID_REQUEST", "Unknown input event type")
    const text = (event as { text?: unknown }).text
    if (type === "text" && (typeof text !== "string" || [...text].length > MAX_TEXT)) {
      throw new ScreenRefusal(400, "INVALID_REQUEST", `text must be a string of at most ${MAX_TEXT} characters`)
    }
  }
  if (value?.display !== undefined && typeof value.display !== "string") throw new ScreenRefusal(400, "INVALID_REQUEST", "display must be a string")
  return { ...(typeof value?.display === "string" ? { display: value.display } : {}), events: events as ScreenInputEvent[] }
}

function describe(event: ScreenInputEvent): { summary: string; point?: ScreenPoint } {
  switch (event.type) {
    case "move":
      return { summary: "Moved the pointer", point: { x: event.x, y: event.y } }
    case "click": {
      const button = event.button && event.button !== "left" ? ` with the ${event.button} button` : ""
      return { summary: `${event.count === 2 ? "Double-clicked" : "Clicked"}${button}`, point: { x: event.x, y: event.y } }
    }
    case "drag":
      return { summary: "Dragged", point: { x: event.to.x, y: event.to.y } }
    case "scroll":
      return { summary: "Scrolled" }
    case "button":
      return { summary: `${event.action === "down" ? "Pressed" : "Released"} the ${event.button} button` }
    case "key":
      return { summary: `${event.action === "down" ? "Pressed" : "Released"} ${event.code}` }
    case "press":
      return { summary: `Pressed ${event.keys.join("+")}` }
    case "text":
      return { summary: `Typed ${[...event.text].length} characters` }
  }
}

/**
 * What an agent's input did, for the panel's caption: the last event that says
 * something, and where the last pointer event landed. A scroll lands where the
 * pointer moved before it.
 */
function summarizeInput(input: ScreenInputRequest): AgentInput {
  let summary: string | undefined
  let point: ScreenPoint | undefined
  for (const event of input.events) {
    const described = describe(event)
    if (event.type === "move") summary ??= described.summary
    else summary = described.summary
    if (described.point) point = described.point
  }
  const display = input.display ?? lastDisplays.find((candidate) => candidate.primary)?.id
  return { summary: summary ?? "Sent input", ...(point ? { point, ...(display ? { display } : {}) } : {}) }
}

/**
 * Send input to the screen. The caller counts as controlling it once the input
 * goes out, since it may act even if the core never answers; what it did is
 * the panel's caption once the core says it was done.
 */
export async function sendScreenInput(input: ScreenInputRequest, caller: ScreenCaller): Promise<void> {
  requireScreenMode("control")
  const admitted = screenAdmission()
  await core("POST", "/input", input, { admitted, needed: "control", sent: () => noteAgent(caller, admitted, true) })
  noteAgent(caller, admitted, true, summarizeInput(input))
}

type SkydiveRequest = { action: "status" } | { action: "send"; text: string }
type SkydiveResult = { status: "closed" | "hidden" | "ready" | "draft" | "working" | "unknown" }

export async function skydiveRequest(request: SkydiveRequest, caller: ScreenCaller, admitted: ScreenAdmission): Promise<SkydiveResult> {
  const control = request.action !== "status"
  const answer = await core("POST", "/skydive", request, {
    admitted, needed: "control", sent: () => noteAgent(caller, admitted, control),
  })
  requireStillAdmitted(admitted, "control", "Skydive status")
  const result = JSON.parse(answer.body.toString("utf8")) as SkydiveResult
  if (control) noteAgent(caller, admitted, true, { summary: "Asked Skydive" })
  return result
}

export interface ScreenShot {
  image: Buffer
  contentType: string
  display: string
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
}

export interface ScreenShotOptions {
  display?: string
  maxWidth?: number
  maxHeight?: number
  format?: "jpeg" | "png"
  quality?: number
}

/** A screenshot answer, from the core or a device's `/api/screen/screenshot`, read from its headers. */
export function screenShotFrom(answer: { headers: IncomingHttpHeaders; body: Buffer }): ScreenShot {
  const number = (name: string) => {
    const value = Number(answer.headers[name])
    return Number.isFinite(value) ? value : 0
  }
  return {
    image: answer.body,
    contentType: String(answer.headers["content-type"] ?? "image/jpeg"),
    display: String(answer.headers["x-screen-display"] ?? ""),
    width: number("x-screen-width"),
    height: number("x-screen-height"),
    sourceWidth: number("x-screen-source-width"),
    sourceHeight: number("x-screen-source-height"),
  }
}

/** The query `options` make for a screenshot. */
export function screenShotQuery(options: ScreenShotOptions): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(options)) if (value !== undefined) query.set(key, String(value))
  return query.size ? `?${query}` : ""
}

/** What the screen showed is not handed over once sharing went off (or, for `control`, control was taken away) while the core read it. */
function requireStillAdmitted(admitted: ScreenAdmission, needed: Needed, what: string): void {
  const lost = admissionLost(admitted, needed)
  if (lost) throw new ScreenRefusal(403, lost, `Screen sharing was ${lost === "SCREEN_DISABLED" ? "turned off" : "turned down to view only"} while ${what} was read, so it is not returned.`)
}

/**
 * A screenshot from the core for `search` (a query string as sent, which the
 * core validates); the caller counts as watching.
 */
export async function takeScreenshot(search: string, caller: ScreenCaller): Promise<ScreenShot> {
  requireScreenMode("view")
  const admitted = screenAdmission()
  const answer = await core("GET", `/screenshot${search}`, undefined, { admitted, needed: "view" })
  requireStillAdmitted(admitted, "view", "the screenshot")
  noteAgent(caller, admitted)
  return screenShotFrom(answer)
}

/** The screen's clipboard text, null when it holds none; the caller counts as watching. */
export async function readScreenClipboard(caller: ScreenCaller): Promise<string | null> {
  requireScreenMode("control")
  const admitted = screenAdmission()
  const answer = await core("GET", "/clipboard", undefined, { admitted, needed: "control" })
  requireStillAdmitted(admitted, "control", "the clipboard")
  noteAgent(caller, admitted)
  const text = (JSON.parse(answer.body.toString("utf-8")) as { text?: unknown }).text
  return typeof text === "string" ? text : null
}

/** Replace the screen's clipboard; the caller counts as controlling the screen. */
export async function writeScreenClipboard(text: string, caller: ScreenCaller): Promise<void> {
  requireScreenMode("control")
  const admitted = screenAdmission()
  await core("PUT", "/clipboard", { text }, { admitted, needed: "control", sent: () => noteAgent(caller, admitted, true) })
  noteAgent(caller, admitted, true, { summary: "Replaced the clipboard" })
}

/**
 * Turn on a display switched off to save power (`SCREEN_DISPLAY_ASLEEP`). It
 * shows the screen and types or clicks nothing, so view only allows it; the
 * caller counts as watching, and the panel captions the wake.
 */
export async function wakeScreenDisplay(display: string | undefined, caller: ScreenCaller): Promise<void> {
  requireScreenMode("view")
  const admitted = screenAdmission()
  await core("POST", "/wake", display === undefined ? {} : { display }, { admitted, needed: "view", sent: () => noteAgent(caller, admitted) })
  noteAgent(caller, admitted, false, { summary: "Woke the display" })
}

/** Stop: every screen socket closes and sharing turns off until a person turns it on again. */
export async function stopScreenSharing(): Promise<void> {
  await setScreenMode("off", { code: "SCREEN_DISABLED", message: SCREEN_DISABLED_MESSAGE })
}

const SCREEN_STOPPED_MESSAGE = "The person at this computer stopped screen sharing from the system. Only they can turn it on again."

/**
 * The core says the person at this computer ended the capture with the
 * system's own control (`SCREEN_STOPPED`): that withdraws consent, as Stop
 * does, for the sharing session it happened in (`admitted`). A report from an
 * earlier session, or a second report, changes nothing.
 */
export async function screenStoppedBySystem(admitted: number, message = SCREEN_STOPPED_MESSAGE): Promise<void> {
  if (screenMode() === "off") return retryUnsavedRevocation() ?? undefined
  if (admitted !== sharingGeneration()) return
  await setScreenMode("off", { code: "SCREEN_STOPPED", message })
}

export function __resetScreenServiceForTest(): void {
  lastDisplays = []
}
