import { hubFetch } from "@/lib/auth"
import { withBase } from "@/lib/device"
import { readJson } from "@/lib/httpJson"
import type {
  ScreenErrorCode,
  ScreenHostState,
  ScreenMode,
  ScreenPermissionKind,
  ScreenStatus,
} from "../../shared/screen/types"

/**
 * The `/api/screen/*` calls, each addressed to a named machine: the Screen
 * panel asks the machine its pane shows, the banner always asks this one.
 * `hubFetch` keeps `withBase`'s answer as it is, so naming the local machine
 * reaches it even while a remote one is active.
 */

export type ScreenResult<T> = { ok: true; value: T } | { ok: false; status: number; code: ScreenErrorCode | null; error: string }

function screenFetch(path: string, deviceId: string, init?: RequestInit): Promise<Response> {
  return hubFetch(withBase(`/api/screen${path}`, deviceId), init)
}

type ScreenFailure = Extract<ScreenResult<never>, { ok: false }>

async function failure(response: Response): Promise<ScreenFailure> {
  const body = await readJson(response)
  return {
    ok: false,
    status: response.status,
    code: typeof body?.code === "string" ? body.code as ScreenErrorCode : null,
    error: typeof body?.error === "string" ? body.error : `The machine answered ${response.status}`,
  }
}

async function call<T>(path: string, deviceId: string, init?: RequestInit): Promise<ScreenResult<T>> {
  let response: Response
  try {
    response = await screenFetch(path, deviceId, init)
  } catch (error) {
    return { ok: false, status: 0, code: null, error: error instanceof Error ? error.message : "The machine did not answer" }
  }
  if (!response.ok) return failure(response)
  if (response.status === 204) return { ok: true, value: undefined as T }
  try {
    return { ok: true, value: await response.json() as T }
  } catch {
    return { ok: false, status: response.status, code: null, error: "The machine sent an unreadable answer" }
  }
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
}

export function fetchScreenStatus(deviceId: string): Promise<ScreenResult<ScreenStatus>> {
  return call("/status", deviceId)
}

export function setScreenMode(deviceId: string, mode: ScreenMode): Promise<ScreenResult<unknown>> {
  return call("/settings", deviceId, jsonInit("PUT", { mode }))
}

export function requestScreenPermission(deviceId: string, kind: ScreenPermissionKind): Promise<ScreenResult<unknown>> {
  return call("/permissions", deviceId, jsonInit("POST", { kind }))
}

/** `text` is null when the clipboard holds no text. */
export function readRemoteClipboard(deviceId: string): Promise<ScreenResult<{ text: string | null }>> {
  return call("/clipboard", deviceId)
}

/** Turn on a display switched off to save power; without `display`, the primary one. */
export function wakeScreenDisplay(deviceId: string, display: string | undefined): Promise<ScreenResult<unknown>> {
  return call("/wake", deviceId, jsonInit("POST", display === undefined ? {} : { display }))
}

export function stopScreenSharing(deviceId: string): Promise<ScreenResult<unknown>> {
  return call("/stop", deviceId, { method: "POST" })
}

export function screenEventsUrl(deviceId: string): string {
  return withBase("/api/screen/events", deviceId)
}

export function screenSocketUrl(deviceId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
  return `${protocol}//${window.location.host}${withBase("/__screen", deviceId)}`
}

export function isScreenHostState(value: unknown): value is ScreenHostState {
  if (typeof value !== "object" || value === null) return false
  const state = value as Partial<ScreenHostState>
  return (state.mode === "off" || state.mode === "view" || state.mode === "control")
    && Array.isArray(state.presence)
    && (state.agentActivity === null || (typeof state.agentActivity === "object" && state.agentActivity !== undefined))
}
