import type { ConnectionStatus, ConnectorAudience, MyConnection, MyConnectionsResponse } from "../../../shared/contracts/connections"

/** Whether anyone signs in to it at all. */
export function needsSignIn(connection: Pick<MyConnection, "auth">): boolean {
  return connection.auth !== "none"
}

/** Whether the caller signs in to it: their own account, or a shared one as someone who manages connections. */
export function signsInTo(connection: Pick<MyConnection, "kind">, manages: boolean): boolean {
  return connection.kind === "personal" || manages
}

/** Signed out on its own, and up to the caller to sign in again. */
export function hasExpired(connection: MyConnection, manages: boolean): boolean {
  return connection.ready && connection.status.state === "expired" && signsInTo(connection, manages)
}

/** Waits for the caller: an account of their own never connected, or one they sign in to that ran out. */
export function awaitsCaller(connection: MyConnection, manages: boolean): boolean {
  if (!connection.ready || !needsSignIn(connection)) return false
  return hasExpired(connection, manages)
    || (connection.kind === "personal" && connection.status.state === "disconnected")
}

/** "Connected as jamie@example.com", or only "Connected" for a service that does not say who. */
export function connectedLabel(status: Pick<ConnectionStatus, "account">): string {
  return status.account ? `Connected as ${status.account}` : "Connected"
}

/** What a finished sign-in says. */
export function connectedNotice(name: string, status: Pick<ConnectionStatus, "account">): string {
  return status.account ? `${name} connected as ${status.account}` : `${name} connected`
}

/** Whether anyone at all may use it. */
export function hasAudience(audience: ConnectorAudience): boolean {
  return audience.everyone || audience.userIds.length > 0
}

/** The caller adds a built-in service by connecting it: they manage connections, and every one is their own. */
export function addsDirectly({ manage, shared }: Pick<MyConnectionsResponse, "manage" | "shared">): boolean {
  return manage && !shared
}
