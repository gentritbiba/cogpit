import { isRecord } from "../../shared/objects"
import type {
  Connector,
  ConnectorAudience,
  ConnectorAuth,
  ConnectorPreset,
  ConnectorService,
  ConnectorToolPolicy,
  HostAccess,
  HostAccessLevel,
} from "../../shared/contracts/connections"
import { invalidRequest } from "../lib/routeRequests"
import { connectionsDirectory } from "./directory"
import { presetById } from "./presets"
import { listApps } from "./service"

/**
 * Reading what an admin sends about a connector. Every reader throws what it
 * refuses. Where the edition offers no shared logins, a connector is personal
 * and for everyone, and a request may leave both out.
 */

const MAX_NAME = 60
const MAX_TEXT = 300
const MAX_TOOLS = 500
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/
const LEVELS: readonly HostAccessLevel[] = ["everyone", "nobody"]

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length > max || /\p{Cc}/u.test(value)) throw invalidRequest(`${field} must be up to ${max} characters`)
  return value.trim()
}

export function readName(value: unknown): string {
  const name = text(value, "The name", MAX_NAME)
  if (name === "") throw invalidRequest("Give it a name")
  return name
}

export function readDescription(value: unknown): string {
  return value === undefined ? "" : text(value, "The description", MAX_TEXT)
}

/** `kept`: who the connector was for already, kept as they are, a disabled account included; anyone added must be someone who may use it now. */
export function readAudience(value: unknown, kept: readonly string[] = []): ConnectorAudience {
  const { shared } = connectionsDirectory()
  if ((isRecord(value) && value.everyone === true) || (!shared && value === undefined)) return { everyone: true }
  if (!shared) throw invalidRequest("Connections here are for everyone who uses this computer")
  if (!isRecord(value) || value.everyone !== false || !Array.isArray(value.userIds)) throw invalidRequest("Choose who can use it")
  const known = (id: string) => kept.includes(id) || connectionsDirectory().person(id) !== null
  const userIds = [...new Set(value.userIds.filter((id): id is string => typeof id === "string" && known(id)))]
  if (userIds.length === 0) throw invalidRequest("Choose at least one person")
  return { everyone: false, userIds }
}

export function readTools(value: unknown): ConnectorToolPolicy {
  if (isRecord(value) && (value.mode === "all" || value.mode === "read")) return { mode: value.mode }
  if (!isRecord(value) || value.mode !== "only" || !Array.isArray(value.tools)) throw invalidRequest("Choose which tools agents may use")
  const tools = [...new Set(value.tools.filter((tool): tool is string => typeof tool === "string" && tool.length <= 200))]
  if (tools.length === 0 || tools.length > MAX_TOOLS) throw invalidRequest("Choose at least one tool")
  return { mode: "only", tools }
}

/** The address of a custom connector: https, or this computer's own. */
export function readUrl(value: unknown): string {
  let url: URL
  try {
    url = new URL(text(value, "The address", 500))
  } catch {
    throw invalidRequest("Enter the full address, starting with https://")
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw invalidRequest("The address must start with https://")
  if (url.username || url.password || url.hash) throw invalidRequest("The address must not contain a password or a #")
  return url.href
}

export function readAuth(value: unknown): ConnectorAuth {
  if (isRecord(value) && value.type === "none") return { type: "none" }
  if (isRecord(value) && value.type === "oauth") {
    const scopes = Array.isArray(value.scopes) ? value.scopes.filter((scope): scope is string => typeof scope === "string" && scope !== "" && !/\s/.test(scope)) : []
    return { type: "oauth", appId: readAppId(value.appId, null), scopes }
  }
  if (isRecord(value) && value.type === "key") {
    const header = value.header ?? "Authorization"
    if (typeof header !== "string" || !HEADER_NAME.test(header)) throw invalidRequest("The header name is not valid")
    return { type: "key", header, prefix: value.prefix === undefined ? "Bearer " : text(`${String(value.prefix)}x`, "The prefix", 32).slice(0, -1) }
  }
  throw invalidRequest("Choose how people sign in")
}

/** A registered sign-in app, of the provider a preset needs when it needs one. */
export function readAppId(value: unknown, provider: string | null): string | null {
  if (value === undefined || value === null) {
    if (provider === null) return null
    return listApps().find((app) => app.provider === provider)?.id ?? null
  }
  const app = listApps().find(({ id }) => id === value)
  if (!app || (provider !== null && app.provider !== provider)) throw invalidRequest("That sign-in app does not exist")
  return app.id
}

/** A preset's chosen services, or the ones it starts with. */
export function presetServices(preset: ConnectorPreset, value: unknown): { services: ConnectorService[]; scopes: string[] } {
  const chosen = Array.isArray(value)
    ? preset.services.filter(({ slug }) => value.includes(slug))
    : preset.services.filter((service) => service.default)
  if (chosen.length === 0) throw invalidRequest("Choose at least one service")
  const own = preset.auth.type === "oauth" ? preset.auth.scopes : []
  return {
    services: chosen.map(({ slug, label, url }) => ({ slug, label, url })),
    scopes: [...new Set([...own, ...chosen.flatMap(({ scopes }) => scopes)])],
  }
}

function readKind(value: unknown): Connector["kind"] {
  if (!connectionsDirectory().shared) {
    if (value === undefined || value === "personal") return "personal"
    throw invalidRequest("Each person signs in with their own account here")
  }
  if (value !== "personal" && value !== "shared") throw invalidRequest("Choose whether it is personal or shared")
  return value
}

export function newConnector(body: Record<string, unknown>, createdBy: string): Omit<Connector, "id" | "createdAt" | "slug"> {
  const kind = readKind(body.kind)
  const name = readName(body.name)
  const common = {
    name,
    description: readDescription(body.description),
    kind,
    audience: readAudience(body.audience),
    tools: readTools(body.tools),
    enabled: true,
    createdBy,
  } as const
  if (body.presetId === null || body.presetId === undefined) {
    return { ...common, presetId: null, services: [{ slug: "main", label: name, url: readUrl(body.url) }], auth: readAuth(body.auth) }
  }
  const preset = typeof body.presetId === "string" ? presetById(body.presetId) : null
  if (!preset) throw invalidRequest("That preset does not exist")
  const { services, scopes } = presetServices(preset, body.services)
  return { ...common, description: common.description || preset.description, presetId: preset.id, services, auth: presetAuth(preset, scopes, body.appId) }
}

export function presetAuth(preset: ConnectorPreset, scopes: string[], appId: unknown): ConnectorAuth {
  if (preset.auth.type === "oauth") return { type: "oauth", appId: preset.auth.provider === null ? null : readAppId(appId, preset.auth.provider), scopes }
  if (preset.auth.type === "key") return { type: "key", header: preset.auth.header, prefix: preset.auth.prefix }
  return { type: "none" }
}

/** A connector as a patch leaves it. */
export function patchedConnector(connector: Connector, patch: Record<string, unknown>): Connector {
  const next = { ...connector }
  if (patch.name !== undefined) next.name = readName(patch.name)
  if (patch.description !== undefined) next.description = readDescription(patch.description)
  if (patch.audience !== undefined) next.audience = readAudience(patch.audience, connector.audience.everyone ? [] : connector.audience.userIds)
  if (patch.tools !== undefined) next.tools = readTools(patch.tools)
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw invalidRequest("enabled must be true or false")
    next.enabled = patch.enabled
  }
  const preset = presetById(connector.presetId)
  if (patch.services !== undefined || patch.appId !== undefined) {
    const appId = patch.appId !== undefined ? patch.appId : next.auth.type === "oauth" ? next.auth.appId : null
    if (preset) {
      const { services, scopes } = presetServices(preset, patch.services ?? connector.services.map(({ slug }) => slug))
      next.services = services
      next.auth = presetAuth(preset, scopes, appId)
    } else if (patch.appId !== undefined && next.auth.type === "oauth") {
      next.auth = { ...next.auth, appId: readAppId(patch.appId, null) }
    }
  }
  return next
}

export function readHostAccess(body: Record<string, unknown>): HostAccess {
  const level = (value: unknown): HostAccessLevel => {
    const found = LEVELS.find((candidate) => candidate === value)
    if (!found) throw invalidRequest("Choose everyone or nobody")
    return found
  }
  return { accounts: level(body.accounts), servers: level(body.servers) }
}
