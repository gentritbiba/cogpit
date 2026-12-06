// ── The renderer's edition seam ─────────────────────────────────────────
//
// An edition package adds UI to core only through these typed slots; a build
// without one renders every slot's personal default. A slot is a component, a
// plain value, a pure function or an external store, never a hook: the UI is
// installed while components are mounted (a hub switching to another edition's
// device), and a hook slot would change their hook order.

import type { ComponentType, ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import type { AdminConnector, ConnectorAudience, ConnectorKind } from "../../shared/contracts/connections"
import type { AccountPublic, Capabilities, CogpitEdition } from "../../shared/contracts/identity"
import type { ListedAccess } from "../../shared/contracts/sessionAccess"
import type { CogpitNotification } from "../../shared/notifications"

/** Identity as a slot may read it: at render time, for the active device. */
export interface EditionIdentity {
  edition: CogpitEdition | null
  user: AccountPublic | null
  hubUser: AccountPublic | null
  can(capability: keyof Capabilities | (string & {})): boolean
}

/** A full-screen view beside sessions, config and Mission Control: core's own Connections, or an edition's. */
export interface EditionMainView {
  id: string
  /** The palette offers "Open {label}" and "Close {label}". */
  label: string
  icon: LucideIcon
  /** Palette search terms. */
  keywords: string
  /** Pure, never a hook. */
  isAvailable(identity: EditionIdentity): boolean
  /** Asked once per app mount, when the view first becomes available, until a view opens; true opens it. */
  openOnStart?(): boolean
  /** Full screen on mobile, so it swallows the tab swipe. */
  locksSwipe?: boolean
  Component: ComponentType<{ onClose(): void }>
}

/** An external store, never a hook, so it can appear under already-mounted providers. */
export interface SessionListFilter {
  subscribe(listener: () => void): () => void
  /** Null is unfiltered, the default list. Opaque: it keys the list cache and each request. */
  getKey(): string | null
  /** Params every list request appends. The same key must return the same object. */
  getQuery(): Readonly<Record<string, string>>
  Control?: ComponentType
  Empty?: ComponentType<{ className?: string }>
}

/** The whole app while a server with account sign-in has no account yet, so its first-time setup is open. */
export interface SetupScreenProps {
  /** Setup signed the caller in. */
  onAuthenticated(): void
  /** Setup closed, by this caller or another: re-reads the server's handshake. */
  onSetupClosed(): Promise<void>
}

/** The whole app while the server keeps the caller out; `gate` is the server's opaque reason. */
export interface GateScreenProps {
  gate: string
  /** The server lets the caller in again. */
  onRestored(): void
  onLogout(): void
}

/** The signed-in account in the app's header, and the way to sign out. */
export interface AccountControlProps {
  onLogout(): void
  /** Opens one of the edition's main views by id. */
  onOpenMainView(id: string): void
  /** Touch-sized, for the mobile header. */
  mobile?: boolean
  className?: string
}

/** In the forms that add and edit a connection: whose account it is, and who may use it. */
export interface ConnectionAudienceFieldProps {
  audience: ConnectorAudience
  onAudienceChange(audience: ConnectorAudience): void
  /** While adding one, starting at its preset's suggestion; absent while editing, where it stays as it was added. */
  kind?: { value: ConnectorKind; onChange(kind: ConnectorKind): void }
}

/**
 * Connections that people share. Personal Cogpit has one owner, whose every
 * connection is their own, so it has none of this.
 */
export interface ConnectionSharing {
  /** Pure, never a hook: whether the active device lets people share connections. */
  isAvailable(identity: EditionIdentity): boolean
  /** In the add and edit forms, after the connection's name. */
  AudienceField: ComponentType<ConnectionAudienceFieldProps>
  /** Around what agents may do with a connection (`children`) in its row in Manage: who may use it, and who connected. */
  People: ComponentType<{ connector: AdminConnector; children: ReactNode }>
}

export interface EditionUi {
  SetupScreen?: ComponentType<SetupScreenProps>
  /** Under the sign-in form of a server with accounts. */
  LoginNotice?: ComponentType
  GateScreen?: ComponentType<GateScreenProps>
  AccountControl?: ComponentType<AccountControlProps>
  /** In the open session's header, beside core's own session actions; not for a sub-agent view. */
  SessionHeaderActions?: ComponentType<{ sessionId: string }>
  /** Beside a session in every session list; `access` is what the row carries, which an edition may extend. */
  SessionBadges?: ComponentType<{ access: ListedAccess | undefined }>
  /** Stands for "View only" under a session the user can read but not drive. */
  ReadOnlyNote?: ComponentType<{ sessionId: string }>
  mainViews?: readonly EditionMainView[]
  connectionSharing?: ConnectionSharing
  sessionListFilter?: SessionListFilter
  onInboxRead?(inbox: readonly CogpitNotification[]): void
}

/** What `@cogpit/edition-ui` exports by default: the UI, and the edition it belongs to. */
export interface EditionUiModule {
  edition: Exclude<CogpitEdition, "personal">
  ui: EditionUi
}
