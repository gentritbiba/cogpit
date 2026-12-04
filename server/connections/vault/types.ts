import type { ConnectorAuth, ConnectionStatus, SignInApp } from "../../../shared/contracts/connections"

/**
 * The vault holds every login and makes every call that needs one. The rest of
 * the server never reads a secret back: it names a connector and an owner.
 */

/** Whose login: one person's, or the shared one everyone uses, kept as `team`. */
export type CredentialOwner = { type: "user"; userId: string } | { type: "team" }

export interface VaultService {
  slug: string
  url: string
}

/** What the vault needs of a connector, handed over with each call. */
export interface VaultConnector {
  id: string
  name: string
  services: VaultService[]
  auth: ConnectorAuth
  /** Set for a sign-in that needs a registered app's provider rules. */
  provider: "google" | "slack" | null
  /** Its tools are the same whoever asks, so a list one person's login got may be shown to another. */
  sameTools: boolean
  /** A tool that says whose account it is, for services whose sign-in does not. */
  identify: { service: string; tool: string; args: Record<string, unknown> } | null
}

export interface StoredConnection extends ConnectionStatus {
  connectorId: string
  owner: CredentialOwner
}

export interface SignInRequest {
  connector: VaultConnector
  owner: CredentialOwner
  redirectUri: string
}

export interface SignInTicket {
  url: string
  state: string
  expiresAt: number
}

/** Who a sign-in belongs to, for the callback to check before finishing it. Null once used or expired. */
export interface PendingSignIn {
  connectorId: string
  owner: CredentialOwner
  expiresAt: number
}

export interface CallbackParams {
  state: string
  code?: string
  error?: string
  iss?: string
}

/** A tool as the service lists it, passed on untouched apart from `_meta`. */
export interface UpstreamTool {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
}

/** The result of a tool call, passed on untouched: `content`, `structuredContent`, `isError`. */
export interface UpstreamResult {
  content: unknown[]
  structuredContent?: unknown
  isError?: boolean
}

/** A form the service wants answered before it goes on (MCP elicitation). */
export interface UpstreamInput {
  mode: "form" | "url"
  message: string
  requestedSchema?: Record<string, unknown>
  url?: string
}

export type UpstreamAnswer =
  | { action: "accept"; content?: Record<string, string | number | boolean | string[]> }
  | { action: "decline" | "cancel" }

export interface CallOptions {
  signal: AbortSignal
  /** A progress message worth showing while the call runs. */
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => void
  /** Asked once per form; a call without it declines. */
  onInput?: (input: UpstreamInput) => Promise<UpstreamAnswer>
}

export type VaultErrorCode =
  /** No login for this owner. */
  | "NOT_CONNECTED"
  /** The login ended: revoked, refused refresh, or bound to endpoints the connector no longer has. */
  | "EXPIRED"
  /** The service or its sign-in could not be reached or answered something else. */
  | "UPSTREAM"
  /** The sign-in's state is unknown, used or expired, or its check failed. */
  | "BAD_SIGN_IN"
  /** The sign-in needs an app nobody has registered. */
  | "NO_APP"
  | "BAD_REQUEST"

/** `message` is a sentence for the person who asked; it never carries a secret. */
export class VaultError extends Error {
  constructor(readonly code: VaultErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "VaultError"
  }
}

export interface Vault {
  /** Opens the store; rejects when it exists but cannot be read. */
  open(): Promise<void>
  /** Closes upstream connections; pending writes land first. */
  close(): Promise<void>

  connections(): Promise<StoredConnection[]>
  beginSignIn(request: SignInRequest): Promise<SignInTicket>
  pendingSignIn(state: string): Promise<PendingSignIn | null>
  /**
   * Exchanges the code and checks the login works. The state is spent whatever
   * happens. `mayCommit` is asked right before the login is stored; on false it
   * is dropped, and an earlier one stays as it was.
   */
  finishSignIn(params: CallbackParams, mayCommit: () => boolean): Promise<StoredConnection>
  /** Saves an API key, or opens a service that needs no sign-in, after checking it works. `mayCommit` as for a sign-in. */
  saveKey(connector: VaultConnector, owner: CredentialOwner, key: string, mayCommit: () => boolean): Promise<StoredConnection>
  disconnect(connectorId: string, owner: CredentialOwner): Promise<void>
  /** Ends every login of a removed connector, or of a removed or disabled person. */
  forget(target: { connectorId: string } | { userId: string }): Promise<void>

  apps(): Promise<SignInApp[]>
  saveApp(app: { id: string; provider: "google" | "slack" | null; label: string; clientId: string; clientSecret?: string }): Promise<SignInApp>
  removeApp(id: string): Promise<void>

  /**
   * A service's tools: asked with `owner`'s login when there is one, else the
   * list last seen for the service, else asked without a login (some services
   * answer). Null when nothing knows them yet, empty when the service has none.
   */
  tools(connector: VaultConnector, service: string, owner: CredentialOwner | null): Promise<UpstreamTool[] | null>
  call(
    connector: VaultConnector,
    service: string,
    owner: CredentialOwner,
    tool: { name: string; arguments: Record<string, unknown> },
    options: CallOptions,
  ): Promise<UpstreamResult>
}
