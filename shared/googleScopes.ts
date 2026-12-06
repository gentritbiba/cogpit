/**
 * What each Google service Cogpit connects asks of an account. Core's presets
 * read it, and so does the sign-in service (packages/auth-relay), which signs
 * no one in for anything else: one list, so the two cannot drift apart.
 */

export const GOOGLE_API = "https://www.googleapis.com/auth/"

const FILES = ["drive.readonly", "drive.file"]

/** By service, as Google names them after `GOOGLE_API`. */
export const GOOGLE_SERVICE_SCOPES = {
  gmail: ["gmail.readonly", "gmail.compose", "gmail.modify"],
  calendar: ["calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly", "calendar.events"],
  drive: FILES,
  docs: [...FILES, "documents.readonly", "documents"],
  sheets: [...FILES, "spreadsheets.readonly", "spreadsheets"],
  slides: [...FILES, "presentations.readonly", "presentations"],
  tasks: ["tasks.readonly", "tasks"],
  contacts: ["directory.readonly", "userinfo.profile", "contacts.readonly"],
  analytics: ["analytics.readonly"],
  searchConsole: ["webmasters.readonly"],
} as const satisfies Record<string, readonly string[]>

/** Who signed in, which every Google sign-in asks for, and the names Google gives them back under. */
export const GOOGLE_IDENTITY_SCOPES = ["openid", "email", "profile", `${GOOGLE_API}userinfo.email`, `${GOOGLE_API}userinfo.profile`]

/** Every scope a Google sign-in of Cogpit's may ask for or be given. */
export const GOOGLE_SCOPES: ReadonlySet<string> = new Set([
  ...Object.values(GOOGLE_SERVICE_SCOPES).flat().map((scope) => GOOGLE_API + scope),
  ...GOOGLE_IDENTITY_SCOPES,
])

const IDENTITY_NAMES: Readonly<Record<string, string>> = { email: `${GOOGLE_API}userinfo.email`, profile: `${GOOGLE_API}userinfo.profile` }

/** A scope as Google gives it back: `email` and `profile` come back as their long names. */
export function googleScopeName(scope: string): string {
  return IDENTITY_NAMES[scope] ?? scope
}
