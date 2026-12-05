import type { IncomingMessage } from "node:http"
import type { ConnectorKind } from "../../shared/contracts/connections"
import type { AgentKind } from "../../shared/session/agent-descriptors"
import type { SessionPrincipal } from "../sessionConstants"

/**
 * Who connections belong to. Everything else — the store, the vault, the
 * gateway agents call and the routes — is core's in every edition; this is
 * what core asks the running edition about its people and sessions instead.
 * Personal edition's answer is one owner (./personalDirectory.ts).
 */

/** Someone who may own a login, as a request would name them. */
export type ConnectionPerson = SessionPrincipal

/** A session as the edition recorded it. */
export interface ConnectionSession {
  /** Who started it. */
  ownerId: string
  /** Its agent, for a session no runtime holds right now; null when unknown. */
  agent: AgentKind | null
}

/** What people do with connections, never a secret, for an edition that keeps a record of it. */
export interface ConnectionEventData {
  "connection.add": Record<string, unknown>
  "connection.change": Record<string, unknown>
  "connection.remove": { connectorId: string; connector: string }
  "connection.connect": { connectorId: string; connector: string; login: string; userId: string }
  "connection.disconnect": { connectorId: string; connector: string; login: string; userId?: string }
  "connection.app_save": { appId: string; provider: string | null; clientId: string }
  "connection.app_remove": { appId: string }
  "connection.host_access": { from: Record<string, unknown>; to: Record<string, unknown> }
  "connection.sign_in_service": { from: string | null; to: string | null }
}

/** A tool call an agent made through the gateway, once it ended. */
export interface ConnectionCall {
  sessionId: string
  agent: AgentKind | null
  connectorId: string
  connector: string
  service: string
  tool: string
  login: ConnectorKind
  /** `ok`, `error`, `cancelled`, `failed`, or why it was refused. */
  outcome: string
  ms: number
}

export interface ConnectionsDirectory {
  /** Offers shared logins and audiences, or personal logins for everyone alike. */
  readonly shared: boolean
  /**
   * Where providers send the browser back to, below the server's address.
   * Without COGPIT_PUBLIC_URL, `fromBrowser` lets a sign-in come back to the
   * address the browser reached the server at; otherwise nobody can sign in
   * until it is set.
   */
  readonly callback: { readonly path: string; readonly fromBrowser: boolean }
  /** Where the store and its vault are kept, and what a store that cannot be read does to boot. */
  readonly storage: {
    /** The directory holding them, under Cogpit's own data directory. */
    dir(dataRoot: string): string
    /**
     * Boot stops when they cannot be read. Otherwise the server starts without
     * connections, leaving the files as they are for someone to restore.
     */
    readonly required: boolean
    /** Ends the message of a store that stops boot: where an operator learns to recover it. */
    readonly help?: string
  }
  /** Someone who may own a login; null once they no longer exist or are disabled. */
  person(userId: string): ConnectionPerson | null
  /** Everyone who may own a login now. */
  people(): ConnectionPerson[]
  /** How cards and messages name someone, whether or not they still have an account. */
  nameOf(userId: string): string
  /** Whom a request acts for; null for someone without an account here, such as a share guest. */
  caller(req: IncomingMessage): ConnectionPerson | null
  /** Whom this browser is signed in to Cogpit as, on a path that answers without a sign-in. */
  signedIn(req: IncomingMessage): ConnectionPerson | null
  /** May manage connectors, sign-in apps and host access. */
  administers(person: ConnectionPerson): boolean
  /** Something, such as the license, keeps people out right now. */
  lockedOut(): boolean
  /** The session's own record; null for one the edition has none of. */
  session(sessionId: string): ConnectionSession | null
  /** Everyone who can see the session through its lineage, besides those who see every one; reads what it must to tell. */
  viewers(sessionId: string): Promise<string[]>
  /** The same, as far as what is already known tells, at once. */
  knownViewers(sessionId: string): string[]
  /** Whether the person may still write in the session. */
  mayWrite(person: ConnectionPerson, sessionId: string): Promise<boolean>
  /** Keep a record of what someone did: `by` is who, or null for a browser not signed in here. Never throws. */
  recordEvent<A extends keyof ConnectionEventData>(req: IncomingMessage, by: ConnectionPerson | null, action: A, data: ConnectionEventData[A]): void
  /** Keep a record of a call an agent made: `by` is whose it was, or null when nobody was known yet. Never throws. */
  recordCall(by: ConnectionPerson | null, call: ConnectionCall): void
}

/** Before connections open at boot: nobody, so nothing reaches anyone's logins. */
const NOBODY: ConnectionsDirectory = {
  shared: false,
  callback: { path: "", fromBrowser: false },
  storage: { dir: (dataRoot) => dataRoot, required: false },
  person: () => null,
  people: () => [],
  nameOf: (userId) => userId,
  caller: () => null,
  signedIn: () => null,
  administers: () => false,
  lockedOut: () => true,
  session: () => null,
  viewers: async () => [],
  knownViewers: () => [],
  mayWrite: async () => false,
  recordEvent: () => {},
  recordCall: () => {},
}

let installed: ConnectionsDirectory = NOBODY

/** The running edition's directory, once connections opened. */
export function connectionsDirectory(): ConnectionsDirectory {
  return installed
}

/** Connections answer to `directory` from now on; null puts back the one that answers for nobody. */
export function installConnectionsDirectory(directory: ConnectionsDirectory | null): void {
  installed = directory ?? NOBODY
}
