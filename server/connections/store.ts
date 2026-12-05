import { randomUUID } from "node:crypto"
import { z } from "zod"
import { canonicalSessionId } from "../../shared/session/agent-descriptors"
import { replaceAll } from "../lib/serialQueue"
import type { Connector, ConnectorService, HostAccess } from "../../shared/contracts/connections"
import { loadOwnerOnlyStore, parseStoreJson } from "../lib/ownerOnlyStore"
import { createSnapshotWriter, type WrittenStore } from "../lib/snapshotWriter"

/**
 * What was set up, never a secret: the connectors, who may use the host's own
 * accounts and the sign-in service an admin chose (`connections.json`), and
 * what people chose per session (`connection-sessions.json`). Logins are the vault's.
 */

const FILE_NAME = "connections.json"
const SESSIONS_FILE_NAME = "connection-sessions.json"
const MAX_CONNECTORS = 100

const service = z.strictObject({ slug: z.string(), label: z.string(), url: z.string() })
const auth = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("oauth"), appId: z.string().nullable(), scopes: z.array(z.string()) }),
  z.strictObject({ type: z.literal("key"), header: z.string(), prefix: z.string() }),
  z.strictObject({ type: z.literal("none") }),
])
const connectorSchema = z.strictObject({
  id: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string(),
  description: z.string(),
  presetId: z.string().nullable(),
  kind: z.enum(["personal", "shared"]),
  audience: z.union([z.strictObject({ everyone: z.literal(true) }), z.strictObject({ everyone: z.literal(false), userIds: z.array(z.string()) })]),
  tools: z.union([
    z.strictObject({ mode: z.enum(["all", "read"]) }),
    z.strictObject({ mode: z.literal("only"), tools: z.array(z.string()) }),
  ]),
  services: z.array(service).min(1),
  auth,
  enabled: z.boolean(),
  createdAt: z.number(),
  createdBy: z.string(),
})
const level = z.enum(["everyone", "nobody"])
const fileSchema = z.strictObject({
  version: z.literal(1),
  connectors: z.array(connectorSchema),
  hostAccess: z.strictObject({ accounts: level, servers: level }),
  /** Written only once an admin chose one, so a file without it still opens in a Cogpit that predates it. */
  signInService: z.string().optional(),
})
const consentSchema = z.strictObject({ userId: z.string(), seenBy: z.array(z.string()) })
const sessionsSchema = z.strictObject({
  version: z.literal(1),
  sessions: z.record(z.string(), z.strictObject({ off: z.array(z.string()), consents: z.array(consentSchema) })),
})

interface SessionChoices {
  /** Connectors switched off in the session. */
  off: string[]
  /** Who allowed their own accounts here, and who could see the session when they did. */
  consents: { userId: string; seenBy: string[] }[]
}

// Unchanged from before connections existed, until an admin says otherwise.
const OPEN_HOST: HostAccess = { accounts: "everyone", servers: "everyone" }
/**
 * While this server cannot read what an admin allowed of the host's own
 * accounts and MCP servers, agents keep neither: a file it cannot read, or one
 * another server keeps and may change at any time, never opens what it closed.
 */
const CLOSED_HOST: HostAccess = { accounts: "nobody", servers: "nobody" }

const connectors = new Map<string, Connector>()
const choices = new Map<string, SessionChoices>()
/** Whether the store was on disk when it was opened. */
let onDisk = false
let hostAccess: HostAccess = OPEN_HOST
/** The sign-in service an admin chose; null for the default. */
let signInService: string | null = null

interface Settings {
  connectors: Map<string, Connector>
  hostAccess: HostAccess
  signInService: string | null
}

function serialize({ connectors: list, hostAccess: host, signInService: service }: Settings): string {
  return JSON.stringify({ version: 1, connectors: [...list.values()], hostAccess: host, ...(service !== null && { signInService: service }) }, null, 2)
}

const writer = createSnapshotWriter("connections store", () => serialize({ connectors, hostAccess, signInService }))
const sessionsWriter = createSnapshotWriter(
  "connection session choices",
  () => JSON.stringify({ version: 1, sessions: Object.fromEntries(choices) }),
  { durable: false },
)

export const connectionStoreWrites: readonly Pick<WrittenStore, "name" | "failingSince">[] = [
  { name: FILE_NAME, failingSince: writer.failingSince },
  { name: SESSIONS_FILE_NAME, failingSince: sessionsWriter.failingSince },
]

/**
 * A missing file is an empty store. One that cannot be read throws, keeping
 * whatever the store could read; without `connections.json`, the host's own
 * accounts and MCP servers stay closed to agents.
 */
export async function initConnectionStore(dir: string): Promise<void> {
  await writer.run(async () => {
    const { value, ...file } = await loadOwnerOnlyStore(dir, FILE_NAME, (raw) => raw === null ? null : fileSchema.parse(parseStoreJson(raw))).catch((error: unknown) => {
      connectors.clear()
      hostAccess = CLOSED_HOST
      throw error
    })
    replaceAll(connectors, new Map((value?.connectors ?? []).map((connector) => [connector.id, connector])))
    hostAccess = value?.hostAccess ?? OPEN_HOST
    signInService = value?.signInService ?? null
    onDisk = value !== null
    writer.attach(file)
  })
  await sessionsWriter.run(async () => {
    const { value, ...file } = await loadOwnerOnlyStore(dir, SESSIONS_FILE_NAME, (raw) => raw === null ? null : sessionsSchema.parse(parseStoreJson(raw)))
    replaceAll(choices, new Map(Object.entries(value?.sessions ?? {})))
    sessionsWriter.attach(file)
  })
}

export async function flushConnectionStore(): Promise<void> {
  await Promise.all([writer.flush(), sessionsWriter.flush()])
}

/** Agents keep none of the host's own accounts and MCP servers, as nothing here can tell what was allowed. */
export function closeHostToAgents(): void {
  hostAccess = CLOSED_HOST
}

/** Keep what was read, and write nothing more to the files: no pending retry either. */
export async function detachConnectionStore(): Promise<void> {
  await Promise.all([writer.detach(), sessionsWriter.detach()])
}

/** Forget what was loaded and write nothing more, to the files or anywhere else. */
export function closeConnectionStore(): void {
  writer.reset()
  sessionsWriter.reset()
  onDisk = false
  connectors.clear()
  choices.clear()
  hostAccess = OPEN_HOST
  signInService = null
}

/** False on a first run, and where the file is missing: an empty list then says nothing about what was set up. */
export function wasOnDisk(): boolean {
  return onDisk
}

// ── Connectors ───────────────────────────────────────────────────────

/** In the order they were added. */
export function listConnectors(): Connector[] {
  return [...connectors.values()]
}

export function mayUse(connector: Pick<Connector, "audience">, userId: string): boolean {
  return connector.audience.everyone || connector.audience.userIds.includes(userId)
}

export function connectorById(id: string): Connector | null {
  return connectors.get(id) ?? null
}

/** What agents know a connector by, before it is made unlike every other's. */
function slugOf(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "connection"
}

/**
 * Change the store in turn with every other change: `change` works on a copy
 * of what the last one left, and only a written copy counts. False from it, or
 * a throw, leaves everything as it is.
 */
async function commit(change: (next: Settings) => boolean): Promise<boolean> {
  return writer.writeAhead(() => {
    const next: Settings = { connectors: new Map(connectors), hostAccess, signInService }
    if (!change(next)) return null
    return {
      content: serialize(next),
      apply: () => {
        replaceAll(connectors, next.connectors)
        hostAccess = next.hostAccess
        signInService = next.signInService
      },
    }
  })
}

/** A connector's services as agents name them: its own name when it has one, `name-service` when it has several. */
export function serverName(connector: Pick<Connector, "slug" | "services">, service: ConnectorService): string {
  return connector.services.length === 1 ? connector.slug : `${connector.slug}-${service.slug}`
}

function namesOf(connector: Pick<Connector, "slug" | "services">): string[] {
  return [connector.slug, ...connector.services.map((service) => serverName(connector, service))]
}

function namesBeside(list: Iterable<Connector>, id: string | null): Set<string> {
  return new Set([...list].filter((connector) => connector.id !== id).flatMap(namesOf))
}

/** Two connections would answer to one name. */
export class NameTakenError extends Error {}

/** Adds a connector under a name of its own, made from `name`. Null when there is no room for another. */
export async function addConnector(input: Omit<Connector, "id" | "createdAt" | "slug">): Promise<Connector | null> {
  let added: Connector | null = null
  await commit((next) => {
    if (next.connectors.size >= MAX_CONNECTORS) return false
    const taken = namesBeside(next.connectors.values(), null)
    const base = slugOf(input.name)
    for (let n = 1; added === null; n += 1) {
      const candidate = { ...input, slug: n === 1 ? base : `${base}-${n}` }
      if (!namesOf(candidate).some((name) => taken.has(name))) added = { ...candidate, id: randomUUID(), createdAt: Date.now() }
    }
    next.connectors.set(added.id, added)
    return true
  })
  return added
}

/** Null when it is gone. Throws a NameTakenError for a change that would give it another's name. */
export async function changeConnector(id: string, change: (connector: Connector) => Connector): Promise<Connector | null> {
  let changed: Connector | null = null
  await commit((next) => {
    const current = next.connectors.get(id)
    if (!current) return false
    changed = change(current)
    const taken = namesBeside(next.connectors.values(), id)
    if (namesOf(changed).some((name) => taken.has(name))) throw new NameTakenError("Another connection already goes by that name")
    next.connectors.set(id, changed)
    return true
  })
  return changed
}

export function removeConnector(id: string): Promise<boolean> {
  return commit((next) => next.connectors.delete(id))
}

export function currentHostAccess(): HostAccess {
  return hostAccess
}

export async function saveHostAccess(saved: HostAccess): Promise<void> {
  await commit((next) => {
    next.hostAccess = saved
    return true
  })
}

/** The sign-in service an admin chose; null while they chose none. */
export function chosenSignInService(): string | null {
  return signInService
}

/** Null goes back to the default. */
export async function saveSignInService(url: string | null): Promise<void> {
  await commit((next) => {
    next.signInService = url
    return true
  })
}

// ── Choices per session ──────────────────────────────────────────────

function keyOf(sessionId: string): string {
  return canonicalSessionId(sessionId) ?? sessionId
}

function choicesOf(sessionId: string): SessionChoices {
  return choices.get(keyOf(sessionId)) ?? { off: [], consents: [] }
}

function putChoices(sessionId: string, next: SessionChoices): void {
  if (next.off.length === 0 && next.consents.length === 0) choices.delete(keyOf(sessionId))
  else choices.set(keyOf(sessionId), next)
  void sessionsWriter.changed()
}

export function isOff(sessionId: string, connectorId: string): boolean {
  return choicesOf(sessionId).off.includes(connectorId)
}

export function switchConnector(sessionId: string, connectorId: string, on: boolean): void {
  const current = choicesOf(sessionId)
  const others = current.off.filter((id) => id !== connectorId)
  putChoices(sessionId, { ...current, off: on ? others : [...others, connectorId] })
}

/** Whether `userId` allowed their accounts here while everyone in `seenBy` could already see the session. */
export function hasConsented(sessionId: string, userId: string, seenBy: readonly string[]): boolean {
  return choicesOf(sessionId).consents.some((consent) => consent.userId === userId && seenBy.every((who) => consent.seenBy.includes(who)))
}

/** Who could see the session when `userId` last allowed their accounts in it; null when they never did. */
export function consentOf(sessionId: string, userId: string): readonly string[] | null {
  return choicesOf(sessionId).consents.find((consent) => consent.userId === userId)?.seenBy ?? null
}

export function recordConsent(sessionId: string, userId: string, seenBy: readonly string[]): void {
  const current = choicesOf(sessionId)
  putChoices(sessionId, { ...current, consents: [...current.consents.filter((consent) => consent.userId !== userId), { userId, seenBy: [...seenBy] }] })
}

export function forgetSessionChoices(sessionId: string): void {
  if (choices.delete(keyOf(sessionId))) void sessionsWriter.changed()
}
