import type { ConnectionsDirectory } from "../connections/directory"
import type {
  EditionActivity,
  EditionAuth,
  EditionBrowsers,
  EditionDeletions,
  EditionModule,
  EditionSessionAccess,
  EditionSessionSettings,
  EditionTurns,
  EditionUnattended,
  NotificationRetention,
  PersistentSessionStore,
} from "./types"

/**
 * The members an installed edition must carry. The team package versions
 * apart from core, so one built against another core is refused at load,
 * before a request or shutdown would reach the member it lacks.
 */

type Member = "function" | "strings" | "string" | "number" | "boolean" | { readonly [name: string]: Member }

const SESSION_STORE = {
  persist: "function",
  restore: "function",
  touch: "function",
  remove: "function",
  removeForUser: "function",
  clear: "function",
  flush: "function",
} as const satisfies Record<keyof PersistentSessionStore, Member>

const AUTH = {
  middleware: "function",
  login: "function",
  admitsSocket: "function",
  administers: "function",
  sessions: SESSION_STORE,
} as const satisfies Record<Exclude<keyof EditionAuth, "signedWebhookIngress">, Member>

const ACCESS = {
  authorizeSession: "function",
  levelOf: "function",
  visibilityFor: "function",
  parseScope: "function",
  markDecided: "function",
  recordSessionOwner: "function",
  removeSessionAccess: "function",
  observeAgentTeam: "function",
  announceSessionConfig: "function",
} as const satisfies Record<keyof EditionSessionAccess, Member>

const ACTIVITY = {
  reportSessionEvent: "function",
  reportAuthEvent: "function",
  reportShareEvent: "function",
  reportShareLogin: "function",
} as const satisfies Record<keyof EditionActivity, Member>

const TURNS = {
  start: "function",
  send: "function",
  hand: "function",
} as const satisfies Record<keyof EditionTurns, Member>

const DELETIONS = {
  keep: "function",
} as const satisfies Record<keyof EditionDeletions, Member>

const SESSION_SETTINGS = {
  settleTurn: "function",
  holdLiveUpdate: "function",
  storeApplied: "function",
  onConfigWrite: "function",
} as const satisfies Record<keyof EditionSessionSettings, Member>

const NOTIFICATION_RETENTION = {
  hostEntries: "number",
  persistDelayMs: "number",
} as const satisfies Record<keyof NotificationRetention, Member>

const BROWSERS = {
  profileForSession: "function",
  profileForCaller: "function",
  reservesName: "function",
  accountOf: "function",
} as const satisfies Record<keyof EditionBrowsers, Member>

const UNATTENDED = {
  issue: "function",
  resolve: "function",
  revoke: "function",
} as const satisfies Record<keyof EditionUnattended, Member>

const CONNECTIONS_DIRECTORY = {
  shared: "boolean",
  callback: { path: "string", fromBrowser: "boolean" },
  storage: { dir: "function", required: "boolean" },
  person: "function",
  people: "function",
  nameOf: "function",
  caller: "function",
  signedIn: "function",
  administers: "function",
  lockedOut: "function",
  session: "function",
  viewers: "function",
  knownViewers: "function",
  mayWrite: "function",
  recordEvent: "function",
  recordCall: "function",
} as const satisfies Record<keyof ConnectionsDirectory, Member>

/** `edition` is how the loader picks a module, `auth` may be null, and `unattended`, `connectionsDirectory` and `startFolder` may be absent. */
const MODULE = {
  boot: "function",
  flush: "function",
  authorize: "function",
  hubProxyRejection: "function",
  me: "function",
  setupRequired: "function",
  unguardedApiPaths: "strings",
  bootNotices: "function",
  registerRoutes: "function",
  access: ACCESS,
  activity: ACTIVITY,
  browsers: BROWSERS,
  turns: TURNS,
  deletions: DELETIONS,
  sessionSettings: SESSION_SETTINGS,
  notificationRetention: NOTIFICATION_RETENTION,
} as const satisfies Record<Exclude<keyof EditionModule, "edition" | "auth" | "unattended" | "connectionsDirectory" | "startFolder">, Member>

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function missingMembers(value: unknown, shape: { readonly [name: string]: Member }, path: string): string[] {
  if (typeof value !== "object" || value === null) return [path]
  const members = value as Record<string, unknown>
  return Object.entries(shape).flatMap(([name, member]) => {
    const at = path ? `${path}.${name}` : name
    if (member === "function") return typeof members[name] === "function" ? [] : [at]
    if (member === "strings") return isStringList(members[name]) ? [] : [at]
    if (member === "number") return Number.isFinite(members[name]) ? [] : [at]
    if (member === "string" || member === "boolean") return typeof members[name] === member ? [] : [at]
    return missingMembers(members[name], member, at)
  })
}

/** What `candidate` lacks of an edition module, as dotted member paths; empty when it has everything. */
export function missingEditionMembers(candidate: object): string[] {
  const missing = missingMembers(candidate, MODULE, "")
  if (!("auth" in candidate)) return [...missing, "auth"]
  const optional = [
    ...("unattended" in candidate && candidate.unattended !== undefined ? missingMembers(candidate.unattended, UNATTENDED, "unattended") : []),
    ...("connectionsDirectory" in candidate && candidate.connectionsDirectory !== undefined
      ? missingMembers(candidate.connectionsDirectory, CONNECTIONS_DIRECTORY, "connectionsDirectory")
      : []),
    ...("startFolder" in candidate && !["function", "undefined"].includes(typeof candidate.startFolder) ? ["startFolder"] : []),
  ]
  if (candidate.auth === null) return [...missing, ...optional]
  const ingress = typeof candidate.auth === "object" && candidate.auth !== null && "signedWebhookIngress" in candidate.auth
    && !["boolean", "undefined"].includes(typeof candidate.auth.signedWebhookIngress) ? ["auth.signedWebhookIngress"] : []
  return [...missing, ...optional, ...missingMembers(candidate.auth, AUTH, "auth"), ...ingress]
}
