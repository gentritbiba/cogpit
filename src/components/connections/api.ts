import type {
  AdminConnector,
  ConnectionStatus,
  ConnectorPatch,
  HostAccess,
  NewConnector,
  SaveKeyRequest,
  SaveSignInApp,
  SessionConnectionsResponse,
  SignInStart,
  SwitchSessionConnectionRequest,
} from "../../../shared/contracts/connections"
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

export function startSignIn(id: string) {
  return requestJson<SignInStart>(connectionPath(id, "sign-in"), "POST", {})
}

/** Ends a sign-in under way, so a page left open cannot finish it. */
export function cancelStartedSignIn(id: string) {
  return requestJson<unknown>(connectionPath(id, "cancel-sign-in"), "POST", {})
}

export function saveKey(id: string, key: string) {
  return requestJson<ConnectionStatus>(connectionPath(id, "key"), "POST", { key } satisfies SaveKeyRequest)
}

export function disconnect(id: string) {
  return requestJson<ConnectionStatus>(connectionPath(id, "disconnect"), "POST", {})
}

export function switchSessionConnection(request: SwitchSessionConnectionRequest) {
  return requestJson<SessionConnectionsResponse>(SESSION_CONNECTIONS_PATH, "PUT", request)
}

export function createConnector(input: NewConnector) {
  return requestJson<AdminConnector>(ADMIN_CONNECTIONS_PATH, "POST", input)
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

export function saveSignInApp(id: string, app: SaveSignInApp) {
  return requestJson<unknown>(signInAppPath(id), "PUT", app)
}

export function removeSignInApp(id: string) {
  return requestJson<unknown>(signInAppPath(id), "DELETE")
}

export function saveHostAccess(access: HostAccess) {
  return requestJson<HostAccess>(`${MY_CONNECTIONS_PATH}/host-access`, "PUT", access)
}
