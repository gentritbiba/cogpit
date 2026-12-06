import type {
  AdminConnector,
  ConnectionStatus,
  ConnectorPatch,
  HostAccess,
  NewConnector,
  SaveKeyRequest,
  SaveSignInApp,
  SaveSignInService,
  SessionConnectionsResponse,
  SignInServiceSetting,
  SignInStart,
  StartSignIn,
  SwitchSessionConnectionRequest,
} from "../../../shared/contracts/connections"
import type { DevicePin } from "@/lib/device"
import { requestJson } from "@/lib/jsonRequest"

export const MY_CONNECTIONS_PATH = "/api/connections"
export const ADMIN_CONNECTIONS_PATH = `${MY_CONNECTIONS_PATH}/admin`
const SESSION_CONNECTIONS_PATH = `${MY_CONNECTIONS_PATH}/session`

function connectionPath(id: string, action: string): string {
  return `${MY_CONNECTIONS_PATH}/${encodeURIComponent(id)}/${action}`
}

function connectorPath(id: string): string {
  return `${ADMIN_CONNECTIONS_PATH}/${encodeURIComponent(id)}`
}

export function connectorToolsPath(id: string): string {
  return connectionPath(id, "tools")
}

/** A session not started yet has no id, so the request names its agent instead. */
export function sessionConnectionsPath(sessionId: string | null, agentKind: string): string {
  const [name, value] = sessionId === null ? ["agent", agentKind] : ["id", sessionId]
  return `${SESSION_CONNECTIONS_PATH}?${name}=${encodeURIComponent(value)}`
}

/** A credential, or the start of one, goes only to the machine and account `pin` holds: see `pinActiveDevice`. */
export function startSignIn(id: string, request: StartSignIn, pin: DevicePin) {
  return requestJson<SignInStart>(connectionPath(id, "sign-in"), "POST", request, pin)
}

/** How one of the caller's sign-ins to it stands, for one that finishes on the server: GET answers `SignInOutcome`. */
export function signInOutcomePath(id: string, attempt: string): string {
  return `${connectionPath(id, "sign-in")}?attempt=${encodeURIComponent(attempt)}`
}

/** The code Google's page showed, for the caller's sign-in `attempt` that waits for it. */
export function submitSignInCode(id: string, attempt: string, code: string, pin: DevicePin) {
  return requestJson<unknown>(`${connectionPath(id, "sign-in")}/code`, "POST", { attempt, code }, pin)
}

/** Ends a sign-in under way, so a page left open cannot finish it. For a named one, says how it stands after: see `SignInOutcome`. */
export function cancelStartedSignIn(id: string, attempt: string | null, pin?: DevicePin) {
  return requestJson<Record<string, unknown>>(connectionPath(id, "cancel-sign-in"), "POST", attempt === null ? {} : { attempt }, pin)
}

export function saveKey(id: string, key: string, pin: DevicePin) {
  return requestJson<ConnectionStatus>(connectionPath(id, "key"), "POST", { key } satisfies SaveKeyRequest, pin)
}

export function disconnect(id: string) {
  return requestJson<ConnectionStatus>(connectionPath(id, "disconnect"), "POST", {})
}

export function switchSessionConnection(request: SwitchSessionConnectionRequest) {
  return requestJson<SessionConnectionsResponse>(SESSION_CONNECTIONS_PATH, "PUT", request)
}

export function createConnector(input: NewConnector, pin?: DevicePin) {
  return requestJson<AdminConnector>(ADMIN_CONNECTIONS_PATH, "POST", input, pin)
}

export function updateConnector(id: string, patch: ConnectorPatch) {
  return requestJson<AdminConnector>(connectorPath(id), "PATCH", patch)
}

export function removeConnector(id: string) {
  return requestJson<unknown>(connectorPath(id), "DELETE")
}

export function disconnectPerson(id: string, userId: string) {
  return requestJson<AdminConnector>(`${connectorPath(id)}/disconnect`, "POST", { userId })
}

function signInAppPath(id: string): string {
  return `${MY_CONNECTIONS_PATH}/apps/${encodeURIComponent(id)}`
}

export function saveSignInApp(id: string, app: SaveSignInApp, pin: DevicePin) {
  return requestJson<unknown>(signInAppPath(id), "PUT", app, pin)
}

export function removeSignInApp(id: string) {
  return requestJson<unknown>(signInAppPath(id), "DELETE")
}

export function saveHostAccess(access: HostAccess) {
  return requestJson<HostAccess>(`${MY_CONNECTIONS_PATH}/host-access`, "PUT", access)
}

export function saveSignInService(url: string) {
  return requestJson<SignInServiceSetting>(`${MY_CONNECTIONS_PATH}/sign-in-service`, "PUT", { url } satisfies SaveSignInService)
}
