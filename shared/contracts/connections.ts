// Browser-safe contracts of connections, shared by the server and the UI (no runtime imports).

/** `personal`: each person signs in with their own account. `shared`: an admin signs in once for everyone (only where the edition offers it). */
export type ConnectorKind = "personal" | "shared"

export type ConnectorAudience = { everyone: true } | { everyone: false; userIds: string[] }

/** The tools agents may call. `only` names them as `<service slug>/<tool name>`. */
export type ConnectorToolPolicy = { mode: "all" } | { mode: "read" } | { mode: "only"; tools: string[] }

/** One MCP endpoint of a connector. */
export interface ConnectorService {
  slug: string
  label: string
  url: string
}

export type ConnectorAuth =
  /** `appId` null: the service registers Cogpit by itself. */
  | { type: "oauth"; appId: string | null; scopes: string[] }
  | { type: "key"; header: string; prefix: string }
  | { type: "none" }

export type ConnectionState = "connected" | "disconnected" | "expired"

/** A login as its owner, or an admin for a shared one, may see it. Never the secret. */
export interface ConnectionStatus {
  state: ConnectionState
  /** Who the service says signed in, such as an email address; null when it does not say. */
  account: string | null
  connectedAt: number | null
  /** Why it expired, in a sentence for its owner. */
  problem: string | null
}

/**
 * The Connections API under `/api/connections`, as `GET /api/hello` reports it
 * (`connectionsApi`). A server without it predates Connections in core.
 */
export const CONNECTIONS_API = 1

/**
 * Where a card's sign-in link starts: `<public address>/api/connections/start/<token>`,
 * whose sign-in comes back to that address; or root-relative, on a server that
 * has none, whose sign-in comes back to `http://<CARD_CALLBACK_HOST>:<its port>`.
 */
export const CONNECTION_START_PATH = "/api/connections/start"
export const CARD_CALLBACK_HOST = "127.0.0.1"

/**
 * Where the sign-in service sends a browser on this computer back to once
 * Google answered: `?id=<sign-in>&handle=<one-time handle>`. It is the only
 * address the service sends a browser to with a handle, always on loopback.
 */
export const SERVICE_RETURN_PATH = "/api/connections/service-return"

// ── What a member sees ─────────────────────────────────────────────

export interface MyConnection {
  id: string
  slug: string
  name: string
  description: string
  presetId: string | null
  kind: ConnectorKind
  auth: ConnectorAuth["type"]
  services: Pick<ConnectorService, "slug" | "label">[]
  /** Where to find the key, for a connection that takes one. */
  keyHelp: { text: string; url: string | null } | null
  /** False while an admin still has to finish the setup, such as the sign-in app. */
  ready: boolean
  status: ConnectionStatus
}

/** GET /api/connections — the connections the caller may use. */
export interface MyConnectionsResponse {
  connections: MyConnection[]
  /** The caller manages connectors, sign-in apps and host access, and signs in to shared accounts. */
  manage: boolean
  /** Connections here can be shared logins for chosen people; without, each is its user's own and for everyone. */
  shared: boolean
}

/** POST /api/connections/:id/sign-in — own account, or an admin for a shared one. Answers `SignInStart`. */
export interface StartSignIn {
  /**
   * `code`: whoever signs in types the code Google's page shows into Cogpit,
   * rather than their browser coming back to it on this computer. Asked for
   * where coming back is uncertain, as through the hub, or did not work.
   */
  handoff?: "code"
  /** The card whose link led here, when the sign-in answers for it. */
  card?: string
}

export interface SignInStart {
  /** The service's sign-in page, for a new tab. */
  url: string
  expiresAt: number
  /** This sign-in, as its status and code name it. */
  attempt: string
  /**
   * Through the sign-in service: the browser comes back to Cogpit on this
   * computer (`return`), or its person types a code (`code`). Null for a
   * sign-in that comes back to Cogpit's callback.
   */
  handoff: "return" | "code" | null
  /** Whose page the sign-in service sends the browser to. Older servers name none: theirs is always Google's. */
  provider?: ProviderId | null
}

/** POST /api/connections/:id/key. Answers `ConnectionStatus`. */
export interface SaveKeyRequest {
  key: string
}

/**
 * GET /api/connections/:id/sign-in?attempt=<attempt> — how one of the caller's
 * sign-ins to it stands, for one that does not finish on a page of Cogpit's.
 */
export interface SignInOutcome {
  /** It connected: this sign-in, whatever others to the connection did. */
  connected: boolean
  /** Whose account it connected, when it did and the service said; null otherwise. */
  account: string | null
  /** Why it did not connect; null while it is under way or connected. */
  failed: string | null
  /**
   * It waits for the code Google's page showed, to be entered here with
   * POST /api/connections/:id/sign-in/code `{ attempt, code }`; `wrong` when the
   * last one entered was not it. Null otherwise.
   */
  code: "needed" | "wrong" | null
}

// POST /api/connections/:id/cancel-sign-in { attempt } answers `SignInOutcome`: that sign-in of the caller's can no
// longer finish, unless it already connected or failed, which it says. Without `attempt`, every one of theirs to it
// ends, and it answers { ok: true }.
// POST /api/connections/:id/disconnect answers `ConnectionStatus`.

export interface ConnectorTool {
  service: string
  name: string
  title: string | null
  description: string | null
  readOnly: boolean
}

/** GET /api/connections/:id/tools — admin. Empty until someone has signed in, for a service that lists none without it. */
export interface ConnectorToolsResponse {
  tools: ConnectorTool[]
}

// ── A session's connections ────────────────────────────────────────

export interface SessionConnection extends MyConnection {
  on: boolean
}

/** GET /api/connections/session?id=<session> (view), or ?agent=<kind> for one not started yet. Empty for an agent that gets none. */
export interface SessionConnectionsResponse {
  connections: SessionConnection[]
  /** The caller may switch connections of this session. */
  canSwitch: boolean
  /** As in `MyConnectionsResponse`. */
  manage: boolean
}

/** PUT /api/connections/session (interact). Answers `SessionConnectionsResponse`. */
export interface SwitchSessionConnectionRequest {
  sessionId: string
  connectorId: string
  on: boolean
}

// ── Admin ──────────────────────────────────────────────────────────

export interface Connector {
  id: string
  slug: string
  name: string
  description: string
  presetId: string | null
  kind: ConnectorKind
  audience: ConnectorAudience
  tools: ConnectorToolPolicy
  services: ConnectorService[]
  auth: ConnectorAuth
  enabled: boolean
  createdAt: number
  createdBy: string
}

export interface AdminConnector extends Connector {
  /** The shared login, for a shared connector. */
  shared: ConnectionStatus | null
  /** Who signed in to a personal connector: that they did, never their account. */
  people: { userId: string; state: ConnectionState }[]
  /** What keeps anyone from signing in; null when ready. */
  setupProblem: string | null
}

/** An OAuth client an admin registered with a provider. The secret is never read back. */
export interface SignInApp {
  id: string
  provider: ProviderId | null
  label: string
  clientId: string
  hasSecret: boolean
}

export type ProviderId = "google" | "slack"

/** PUT /api/connections/apps/:id — admin. A secret left out keeps the stored one. */
export interface SaveSignInApp {
  provider: ProviderId | null
  label: string
  clientId: string
  clientSecret?: string
}

/** Who may use what is signed in on the host itself. */
export type HostAccessLevel = "everyone" | "nobody"

export interface HostAccess {
  /** Accounts connected inside the agents' shared subscriptions. */
  accounts: HostAccessLevel
  /** MCP servers set up on the host or in a project. */
  servers: HostAccessLevel
}

export interface PresetService extends ConnectorService {
  scopes: string[]
  /** Chosen when the preset is added. */
  default: boolean
}

export interface ConnectorPreset {
  id: string
  name: string
  /** Where it stands in the list of presets. */
  group: string
  description: string
  /** Suggested when added. */
  kind: ConnectorKind
  tools: ConnectorToolPolicy
  auth:
    | { type: "oauth"; provider: ProviderId | null; scopes: string[] }
    | { type: "key"; header: string; prefix: string; help: string; helpUrl: string | null }
    | { type: "none" }
  services: PresetService[]
}

/**
 * The sign-in service Google sign-ins go through where no Google app of your
 * own is set up: Cogpit's at auth.cogpit.dev, or a deployment of the same
 * Worker. It holds the app's secret, so this server needs none.
 */
export interface SignInServiceSetting {
  /** Null while COGPIT_SIGNIN_SERVICE_URL names no service and no admin chose one: Google and Slack then need an app of your own. */
  url: string | null
  /** Where an empty setting goes back to; null while COGPIT_SIGNIN_SERVICE_URL names no service. */
  defaultUrl: string | null
  /** Whom it signs in with. Older servers name none: theirs is Google alone. */
  providers?: ProviderId[]
}

/** Whether a server's sign-in service signs in with `provider`, when it has an address. */
export function serviceSignsInWith(setting: SignInServiceSetting | undefined, provider: ProviderId): boolean {
  return setting !== undefined && (setting.providers ?? ["google"]).includes(provider)
}

/** PUT /api/connections/sign-in-service — admin. An empty `url` goes back to the default. Answers `SignInServiceSetting`. */
export interface SaveSignInService {
  url: string
}

/** GET /api/connections/admin — admin. */
export interface AdminConnectionsResponse {
  connectors: AdminConnector[]
  apps: SignInApp[]
  presets: ConnectorPreset[]
  hostAccess: HostAccess
  /** The redirect URL to register with a provider, at the server's public address or, where the edition allows it, the one this browser reached; null while there is none. */
  callbackUrl: string | null
  /** Absent from a server that predates the sign-in service, which needs a Google app before anyone signs in to Google. */
  signInService?: SignInServiceSetting
}

/** POST /api/connections/admin — from a preset, or a custom address. Answers `AdminConnector`. */
export interface NewConnector {
  presetId: string | null
  name: string
  description?: string
  kind: ConnectorKind
  audience: ConnectorAudience
  tools: ConnectorToolPolicy
  /** Preset services to include, by slug. */
  services?: string[]
  /** A custom connector's endpoint. */
  url?: string
  /** A custom connector's sign-in; a preset brings its own. */
  auth?: ConnectorAuth
  /** The sign-in app to use when the preset needs one. */
  appId?: string | null
  /** A preset's API key sign-in for a shared connector may bring the key along. */
  key?: string
}

/** PATCH /api/connections/admin/:id — changes the fields it names. Answers `AdminConnector`. DELETE removes it and every login. */
export interface ConnectorPatch {
  name?: string
  description?: string
  audience?: ConnectorAudience
  tools?: ConnectorToolPolicy
  services?: string[]
  appId?: string | null
  enabled?: boolean
}

// POST /api/connections/admin/:id/disconnect { userId } ends one person's login. Answers `AdminConnector`.

// DELETE /api/connections/apps/:id — admin. Refused while a connector signs in with it.

/** PUT /api/connections/host-access — admin. */
export type SaveHostAccess = HostAccess

// ── The callback page ──────────────────────────────────────────────

/** POST /api/connections/callback — from the page the provider sent the browser back to. */
export interface FinishSignInRequest {
  state: string
  code?: string
  error?: string
  iss?: string
  /** The person confirmed the account the page named. */
  confirmed?: boolean
}

export type FinishSignInResponse =
  | { result: "connected"; connector: string; account: string | null }
  /** Nobody is signed in to Cogpit in this browser: the page asks before going on. */
  | { result: "confirm"; connector: string; person: string }
  | { result: "failed"; message: string }
