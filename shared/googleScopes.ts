/**
 * What each Google service Cogpit connects asks of an account. Core's presets
 * read it, and so does the sign-in service (packages/auth-relay), which signs
 * no one in for anything else: one list, so the two cannot drift apart.
 */

export const GOOGLE_API = "https://www.googleapis.com/auth/"

const FILES = ["drive.readonly", "drive.file"]

/**
 * By service, as Google names them after `GOOGLE_API`: the narrowest set each
 * service's tools work with. A connection held to read-only tools still asks
 * for these; Cogpit, not the scope, keeps its agents to reading.
 */
export const GOOGLE_SERVICE_SCOPES = {
  gmail: ["gmail.modify"],
  calendar: ["calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events"],
  drive: FILES,
  docs: [...FILES, "documents"],
  sheets: [...FILES, "spreadsheets"],
  slides: [...FILES, "presentations"],
  tasks: ["tasks"],
  contacts: ["directory.readonly", "userinfo.profile", "contacts.readonly"],
  analytics: ["analytics.readonly"],
  searchConsole: ["webmasters.readonly"],
} as const satisfies Record<string, readonly string[]>

/** Who signed in, which every Google sign-in asks for, and the names Google gives them back under. */
export const GOOGLE_IDENTITY_SCOPES = ["openid", "email", "profile", `${GOOGLE_API}userinfo.email`, `${GOOGLE_API}userinfo.profile`]

/**
 * Asked for beside the ones above until Cogpit 3.13: the sign-in service still
 * signs those versions in, and renews the sign-ins they made.
 */
const RETIRED_SCOPES = ["gmail.readonly", "gmail.compose", "calendar.events.readonly", "documents.readonly", "spreadsheets.readonly", "presentations.readonly", "tasks.readonly"]

/** Every scope a Google sign-in of Cogpit's may ask for or be given. */
export const GOOGLE_SCOPES: ReadonlySet<string> = new Set([
  ...[...Object.values(GOOGLE_SERVICE_SCOPES).flat(), ...RETIRED_SCOPES].map((scope) => GOOGLE_API + scope),
  ...GOOGLE_IDENTITY_SCOPES,
])

const IDENTITY_NAMES: Readonly<Record<string, string>> = { email: `${GOOGLE_API}userinfo.email`, profile: `${GOOGLE_API}userinfo.profile` }

/** A scope as Google gives it back: `email` and `profile` come back as their long names. */
export function googleScopeName(scope: string): string {
  return IDENTITY_NAMES[scope] ?? scope
}
