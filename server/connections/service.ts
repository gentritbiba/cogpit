import { listenerSet } from "../lib/listenerSet"
import type { Connector, ConnectorPreset, ConnectionStatus, SignInApp } from "../../shared/contracts/connections"
import { connectionsDirectory } from "./directory"
import { openVault } from "./vault"
import { providerLabel } from "./vault/providers"
import type { CredentialOwner, StoredConnection, UpstreamTool, Vault, VaultConnector } from "./vault/types"
import { identifyFor, presetById, presetScopes } from "./presets"
import { SERVICE_ADDRESS_PROBLEM, signInServiceSetting } from "./signInService"
import { connectorById, listConnectors, mayUse, wasOnDisk } from "./store"

/** The open vault, and what the server remembers of it so a list never waits on it. */

const DISCONNECTED: ConnectionStatus = { state: "disconnected", account: null, connectedAt: null, problem: null }

let vault: Vault | null = null
let connections: StoredConnection[] = []
let apps: SignInApp[] = []
/** Each service's tools as last seen, by `listKey`. */
const toolLists = new Map<string, UpstreamTool[]>()

const changes = listenerSet<{ connectorId: string; owner: CredentialOwner }>((error) => {
  console.error("[connections] A connection listener failed:", error)
})

/** Open the vault in `dir`, beside the store. */
export async function openConnections(dir: string): Promise<void> {
  const opened = openVault(dir)
  await opened.open()
  vault = opened
  await refresh()
  await endUnowned()
  // Known before the first agent asks, for services whose tools need no sign-in to list or were seen before.
  for (const connector of listConnectors()) void learnTools(connector, null)
}

/** End the logins a server that went down could not: of removed connectors, and of people who lost the account or the connection. */
async function endUnowned(): Promise<void> {
  if (!wasOnDisk()) {
    if (connections.length > 0) console.error("[connections] connections.json is missing, though people are signed in. Their logins are kept; restore the file from a backup.")
    return
  }
  for (const { connectorId, owner } of connections) {
    const connector = connectorById(connectorId)
    const kept = connector !== null && (owner.type === "team" || (connectionsDirectory().person(owner.userId) !== null && mayUse(connector, owner.userId)))
    if (!kept) await currentVault().disconnect(connectorId, owner)
  }
  await refresh()
}

/** See what every service of a connector offers, as far as `owner`'s login or none can tell. */
export async function learnTools(connector: Connector, owner: CredentialOwner | null): Promise<void> {
  await Promise.all(connector.services.map(({ slug }) => toolsOf(connector, slug, owner).catch(() => null)))
}

export async function closeConnections(): Promise<void> {
  const open = vault
  vault = null
  await open?.close()
}

/** Whether connections opened: agents get none, and their routes answer nothing, while they are closed. */
export function connectionsOpen(): boolean {
  return vault !== null
}

export function currentVault(): Vault {
  if (!vault) throw new Error("The connections vault is not open")
  return vault
}

export function __useVaultForTest(replacement: Vault | null): Promise<void> {
  vault = replacement
  connections = []
  apps = []
  toolLists.clear()
  return replacement ? refresh() : Promise.resolve()
}

async function refresh(): Promise<void> {
  const [nextConnections, nextApps] = await Promise.all([currentVault().connections(), currentVault().apps()])
  connections = nextConnections
  apps = nextApps
}

/** Told once per sign-in, sign-out or expiry the server learns of. */
export function onConnectionChange(listener: (change: { connectorId: string; owner: CredentialOwner }) => void): () => void {
  return changes.add(listener)
}

/** A disabled account keeps no logins. */
export async function forgetPerson(userId: string): Promise<void> {
  if (!vault) return
  await vault.forget({ userId })
  await refresh()
}

/** Read the vault again and tell listeners what changed for this login. */
export async function connectionChanged(connectorId: string, owner: CredentialOwner): Promise<void> {
  await refresh()
  changes.emit({ connectorId, owner })
}

function sameOwner(a: CredentialOwner, b: CredentialOwner): boolean {
  if (a.type === "team" || b.type === "team") return a.type === b.type
  return a.userId === b.userId
}

export function statusOf(connectorId: string, owner: CredentialOwner): ConnectionStatus {
  const found = connections.find((connection) => connection.connectorId === connectorId && sameOwner(connection.owner, owner))
  if (!found) return DISCONNECTED
  const { state, account, connectedAt, problem } = found
  return { state, account, connectedAt, problem }
}

/** Everyone's logins to a personal connector, without their accounts. */
export function peopleConnected(connectorId: string): { userId: string; state: ConnectionStatus["state"] }[] {
  return connections.flatMap(({ connectorId: id, owner, state }) => (
    id === connectorId && owner.type === "user" ? [{ userId: owner.userId, state }] : []
  ))
}

export function listApps(): SignInApp[] {
  return apps
}

export async function appsChanged(): Promise<void> {
  await refresh()
}

/** Whose login a connector uses when `userId` asks. */
export function ownerFor(connector: Pick<Connector, "kind">, userId: string): CredentialOwner {
  return connector.kind === "shared" ? { type: "team" } : { type: "user", userId }
}

/** The login a connector has for `userId`, while it can be used. */
export function usableLogin(connector: Connector, userId: string): CredentialOwner | null {
  const owner = ownerFor(connector, userId)
  return statusOf(connector.id, owner).state === "connected" ? owner : null
}

export function vaultConnector(connector: Connector): VaultConnector {
  const preset = presetById(connector.presetId)
  const provider = preset?.auth.type === "oauth" ? preset.auth.provider : null
  return {
    id: connector.id,
    name: connector.name,
    services: connector.services.map(({ slug, label, url }) => ({ slug, label, url })),
    auth: currentAuth(connector, preset),
    provider: provider ?? apps.find((app) => connector.auth.type === "oauth" && app.id === connector.auth.appId)?.provider ?? null,
    sameTools: hasSameTools(connector),
    identify: identifyFor(connector.presetId),
    ...(preset?.id === "figma-files" && { adapter: "figma" }),
  }
}

/** A preset's connection asks for what its preset asks today, not what it asked when it was added. */
function currentAuth(connector: Connector, preset: ConnectorPreset | null): Connector["auth"] {
  if (!preset || connector.auth.type !== "oauth") return connector.auth
  const chosen = preset.services.filter(({ slug }) => connector.services.some((service) => service.slug === slug))
  return chosen.length === 0 ? connector.auth : { ...connector.auth, scopes: presetScopes(preset, chosen) }
}

/** A custom personal connection may list what only its person has; a preset lists the same for everyone, and a shared one has one account. */
function hasSameTools(connector: Connector): boolean {
  return connector.presetId !== null || connector.kind === "shared"
}

/** Whose sign-in page a connector's sign-in shows: Google's, Slack's, or the service's own. */
export function signInPageName(connector: Connector): string {
  const { provider } = vaultConnector(connector)
  return provider === null ? connector.name : providerLabel(provider)
}

/** Google's or Slack's, without an app of its own: Cogpit's own app there, through the sign-in service. */
export function signsInThroughService(connector: Connector): boolean {
  const { auth } = connector
  return auth.type === "oauth" && auth.appId === null && vaultConnector(connector).provider !== null
}

/** The sign-in service a connector signs in through; null for one that does not, or while the service's address is wrong. */
export function signInServiceFor(connector: Connector): string | null {
  return signsInThroughService(connector) ? signInServiceSetting().url : null
}

/** What keeps anyone from signing in to a connector; null when nothing does. */
export function setupProblem(connector: Connector): string | null {
  const preset = presetById(connector.presetId)
  const provider = preset?.auth.type === "oauth" ? preset.auth.provider : null
  if (connector.auth.type !== "oauth" || (provider === null && connector.auth.appId === null)) return null
  const { appId } = connector.auth
  if (appId !== null && apps.some((app) => app.id === appId)) return null
  if (signsInThroughService(connector)) return signInServiceSetting().url === null ? SERVICE_ADDRESS_PROBLEM : null
  if (provider === "google") return "Set up Google sign-in first"
  if (provider === "slack") return "Set up the Slack app first"
  return "Its sign-in app is missing"
}

function listKey(connector: Connector, service: string, owner: CredentialOwner | null): string {
  const whose = hasSameTools(connector) || owner?.type !== "user" ? "" : owner.userId
  return `${connector.id}/${service}/${whose}`
}

/** A service's tools, null while nothing knows them. Remembered, so later lists and revisions need no call. */
export async function toolsOf(connector: Connector, service: string, owner: CredentialOwner | null): Promise<UpstreamTool[] | null> {
  const key = listKey(connector, service, owner)
  try {
    const listed = await currentVault().tools(vaultConnector(connector), service, owner)
    if (listed !== null) toolLists.set(key, listed)
  } catch (error) {
    if (!toolLists.has(key)) throw error
  } finally {
    // A list asked with a login may have found its service refusing it, or serving it again.
    if (owner) await refresh()
  }
  return toolLists.get(key) ?? null
}

/** The tools as `owner` last saw them, so an agent can be handed them at once; null when nobody who may share them has. */
export function knownTools(connector: Connector, service: string, owner: CredentialOwner | null): UpstreamTool[] | null {
  return toolLists.get(listKey(connector, service, owner)) ?? null
}

export function forgetTools(connectorId: string): void {
  for (const key of [...toolLists.keys()]) if (key.startsWith(`${connectorId}/`)) toolLists.delete(key)
}
