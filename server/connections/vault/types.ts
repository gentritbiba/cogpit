import type { ConnectorAuth, ConnectionStatus, SignInApp } from "../../../shared/contracts/connections"

/**
 * The vault holds every login and makes every call that needs one. The rest of
 * the server never reads a secret back: it names a connector and an owner.
 */

/** Whose login: one person's, or the shared one everyone uses, kept as `team`. */
export type CredentialOwner = { type: "user"; userId: string } | { type: "team" }

export interface VaultService {
  slug: string
  /** What people call it, such as Gmail. */
  label: string
  url: string
}

/** What the vault needs of a connector, handed over with each call. */
export interface VaultConnector {
  id: string
  name: string
  services: VaultService[]
  adapter?: "figma"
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

/**
 * Where the provider sends the browser back to: this server's callback, or a
 * sign-in service at `url`, which keeps the answer until the server claims it.
 */
export type SignInReturn =
  | { type: "callback"; redirectUri: string }
  /** `back`: where on loopback the browser takes the handle back to, for a browser on this computer; null for a completion code. */
  | { type: "service"; url: string; back: string | null }

export interface SignInRequest {
  connector: VaultConnector
  owner: CredentialOwner
  returnTo: SignInReturn
}

/** How asking the sign-in service for a sign-in's answer went. */
export type ClaimOutcome =
  | { status: "connected"; connection: StoredConnection }
  /** The person is still at it, or the service cannot be reached for now. */
  | { status: "pending" }
  /** Google answered: the service waits for the handle or the completion code. */
  | { status: "answered" }
  /** The completion code given was not the sign-in's; more tries are left. */
  | { status: "wrong" }
  /** The service asked to be asked less often, after this long when it said. */
  | { status: "busy"; retryAfterMs: number | null }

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

/** What a request carries to say whose it is. */
export interface LoginHeader {
  name: string
  value: string
  /** The part of `value` that must never come back in an answer. */
  secret: string
}

/** The login behind a target, kept by whoever stores it. */
export interface Login {
  /** Null for a service that needs none. Throws when there is no login to use. */
  current(): Promise<LoginHeader | null>
  /** The service refused `refused`: another header worth one retry, or null. Throws when the login is over. */
  renew(refused: LoginHeader | null): Promise<LoginHeader | null>
  /** The service refuses this login for good, `said` being its own reason when it gave one. Resolves what to tell the person. */
  end(said?: ServiceRefusal | null): Promise<VaultError>
  /**
   * Set for a login being tried, whose end() shows the service's reason: every
   * secret behind it, none of which that reason may carry. Without it, no
   * refusal is read for a reason.
   */
  readonly refusalSecrets?: readonly string[]
  /** Told the moment the service refuses, before its reason is read, which a deadline may cut short. */
  refusing?(): void
}

/** Why a service refused a login: its own sentence and the codes it gave, both cleaned for showing. */
export interface ServiceRefusal {
  said: string | null
  codes: string[]
}

export interface UpstreamTarget {
  /** The service, as the person knows it. */
  name: string
  url: URL
  /** Asked the 2026-07-28 way from the start. */
  stateless: boolean
  adapter?: VaultConnector["adapter"]
  /** Whose session this is: one per login and address. */
  holder: string
  login: Login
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

/**
 * `message` is a sentence for the person who asked, which agents may also read;
 * it never carries a secret. `detail`, when there is one, is what a service said
 * in its own words: shown to the person only, never handed to an agent.
 */
export class VaultError extends Error {
  readonly detail: string | null
  constructor(readonly code: VaultErrorCode, message: string, options?: ErrorOptions & { detail?: string | null }) {
    super(message, options)
    this.name = "VaultError"
    this.detail = options?.detail ?? null
  }
}

/** What a person reads about `error`: its sentence, then what the service said, if anything. */
export function forPerson(error: VaultError): string {
  return error.detail === null ? error.message : `${error.message} ${error.detail}`
}

export interface Vault {
  /** Opens the store; rejects when it exists but cannot be read. */
  open(): Promise<void>
  /** Closes upstream connections; pending writes land first. */
  close(): Promise<void>

  connections(): Promise<StoredConnection[]>
  beginSignIn(request: SignInRequest): Promise<SignInTicket>
  pendingSignIn(state: string): Promise<PendingSignIn | null>
  /** Lets go of a sign-in nothing will finish any more, as one cancelled, so it counts against no limit. */
  cancelSignIn(state: string): Promise<void>
  /**
   * Exchanges the code and checks the login works. The state is spent whatever
   * happens. `mayCommit` is asked right before the login is stored; on false it
   * is dropped, and an earlier one stays as it was.
   */
  finishSignIn(params: CallbackParams, mayCommit: () => boolean): Promise<StoredConnection>
  /**
   * Asks the sign-in service for the answer to a sign-in that went through it,
   * with `proof` that its person is here: the handle their browser brought
   * back, the completion code they typed, or nothing yet. As finishSignIn once
   * it ends, the state spent whatever happens.
   */
  claimSignIn(state: string, proof: string, mayCommit: () => boolean): Promise<ClaimOutcome>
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
