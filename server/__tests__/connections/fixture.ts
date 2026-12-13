import { afterEach, beforeEach } from "vitest"
import type { Connector, SignInApp } from "../../../shared/contracts/connections"
import { __resetHostPromptsForTest } from "../../agents/hostPrompts"
import { __resetActorsForTest } from "../../connections/actors"
import { installConnectionsDirectory, type ConnectionsDirectory } from "../../connections/directory"
import { __resetLaunchesForTest } from "../../connections/launches"
import { __useVaultForTest, connectionChanged } from "../../connections/service"
import { __resetStartLinksForTest } from "../../connections/signIns"
import { closeConnectionStore, addConnector, changeConnector, flushConnectionStore, initConnectionStore } from "../../connections/store"
import { VaultError, type CallOptions, type CredentialOwner, type StoredConnection, type UpstreamResult, type UpstreamTool, type Vault } from "../../connections/vault/types"
import { resetServerPortForTest, setServerPort } from "../../lib/portFile"

/** The connections store on disk, a vault in memory and `directory` answering who is who, for every test in the calling file. */

export interface VaultCall {
  connectorId: string
  service: string
  owner: CredentialOwner
  tool: string
  args: Record<string, unknown>
}

export interface FakeVault {
  calls: VaultCall[]
  /** Answers the next calls; the default says whose login ran. */
  answer: (call: VaultCall, options: CallOptions) => Promise<UpstreamResult>
  /** Null while nothing knows them. */
  tools: UpstreamTool[] | null
  /** Runs while a finished sign-in is on its way from the provider. */
  arriving: () => Promise<void>
  /** Told whose login a list was asked with. */
  listing: (owner: CredentialOwner | null) => void | Promise<void>
  disconnected: { connectorId: string; owner: CredentialOwner }[]
  forgotten: unknown[]
  /** Where each sign-in was told to send the browser back to, or the sign-in service it went through, oldest first. */
  redirects: string[]
  /** A finished sign-in, as the callback leaves it. */
  signIn(connectorId: string, owner: CredentialOwner, account?: string | null): Promise<void>
  expire(connectorId: string, owner: CredentialOwner): void
}

export interface ConnectionsSetup {
  /** The store's directory. */
  dir: () => string
  directory: ConnectionsDirectory
  /** COGPIT_PUBLIC_URL for the test; none when null. */
  publicUrl: string | null
}

export const READ_TOOL: UpstreamTool = { name: "look", description: "Reads", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }
export const WRITE_TOOL: UpstreamTool = { name: "change", description: "Writes", inputSchema: { type: "object", properties: {} } }

function same(a: CredentialOwner, b: CredentialOwner): boolean {
  return a.type === "user" && b.type === "user" ? a.userId === b.userId : a.type === b.type
}

export function useConnections({ dir, directory, publicUrl }: ConnectionsSetup): FakeVault {
  const held: StoredConnection[] = []
  let signedIn = 0
  const apps: SignInApp[] = []
  const pending = new Map<string, { connectorId: string; owner: CredentialOwner; expiresAt: number }>()
  let started = 0
  const find = (connectorId: string, owner: CredentialOwner) => held.find((connection) => connection.connectorId === connectorId && same(connection.owner, owner))
  const drop = (gone: (connection: StoredConnection) => boolean) => {
    for (const connection of held.filter(gone)) held.splice(held.indexOf(connection), 1)
  }
  const put = (connectorId: string, owner: CredentialOwner, account: string | null): StoredConnection => {
    drop((connection) => connection.connectorId === connectorId && same(connection.owner, owner))
    const connection: StoredConnection = { connectorId, owner, state: "connected", account, connectedAt: (signedIn += 1), problem: null }
    held.push(connection)
    return connection
  }
  const fake: FakeVault = {
    calls: [],
    answer: async ({ owner }) => ({ content: [{ type: "text", text: owner.type === "team" ? "as the team" : `as ${owner.userId}` }] }),
    tools: null,
    listing: () => {},
    arriving: async () => {},
    disconnected: [],
    forgotten: [],
    redirects: [],
    async signIn(connectorId, owner, account = null) {
      put(connectorId, owner, account)
      await connectionChanged(connectorId, owner)
    },
    expire(connectorId, owner) {
      const connection = find(connectorId, owner)
      if (connection) connection.state = "expired"
    },
  }
  const vault: Vault = {
    open: async () => {},
    close: async () => {},
    connections: async () => held.map((connection) => ({ ...connection })),
    async beginSignIn({ connector, owner, returnTo }) {
      const state = `state-${++started}`
      pending.set(state, { connectorId: connector.id, owner, expiresAt: Date.now() + 60_000 })
      fake.redirects.push(returnTo.type === "callback" ? returnTo.redirectUri : returnTo.url)
      return { url: `https://provider.example/authorize?state=${state}`, state, expiresAt: Date.now() + 60_000 }
    },
    pendingSignIn: async (state) => pending.get(state) ?? null,
    cancelSignIn: async (state) => {
      pending.delete(state)
    },
    // The fake never signs in through a sign-in service: personal.test.ts and signInService.test.ts use the real vault for that.
    claimSignIn: async () => {
      throw new VaultError("BAD_SIGN_IN", "This sign-in was already used or took too long. Start it again.")
    },
    async finishSignIn({ state, error }, mayCommit) {
      const found = pending.get(state)
      pending.delete(state)
      if (!found || error) throw new VaultError("BAD_SIGN_IN", "The sign-in was cancelled.")
      await fake.arriving()
      if (!mayCommit()) throw new VaultError("BAD_SIGN_IN", "Nothing was connected.")
      return put(found.connectorId, found.owner, "jamie@example.com")
    },
    saveKey: async (connector, owner, key, mayCommit) => {
      if (key === "wrong") throw new VaultError("UPSTREAM", "The key was not accepted.")
      if (key === "revoked") throw new VaultError("BAD_SIGN_IN", `${connector.name} did not accept this key.`, { detail: `${connector.name} said: "This key was revoked." (UNAUTHENTICATED)` })
      await fake.arriving()
      if (!mayCommit()) throw new VaultError("BAD_SIGN_IN", "Nothing was connected.")
      return put(connector.id, owner, null)
    },
    async disconnect(connectorId, owner) {
      fake.disconnected.push({ connectorId, owner })
      drop((connection) => connection.connectorId === connectorId && same(connection.owner, owner))
    },
    async forget(target) {
      fake.forgotten.push(target)
      drop((connection) => "connectorId" in target ? connection.connectorId === target.connectorId : connection.owner.type === "user" && connection.owner.userId === target.userId)
    },
    apps: async () => [...apps],
    async saveApp({ clientSecret, ...app }) {
      const saved = { ...app, hasSecret: clientSecret !== undefined }
      const at = apps.findIndex(({ id }) => id === app.id)
      if (at >= 0) apps[at] = saved
      else apps.push(saved)
      return saved
    },
    async removeApp(id) {
      const at = apps.findIndex((app) => app.id === id)
      if (at >= 0) apps.splice(at, 1)
    },
    tools: async (_connector, _service, owner) => {
      await fake.listing(owner)
      return fake.tools
    },
    async call(connector, service, owner, tool, options) {
      const call = { connectorId: connector.id, service, owner, tool: tool.name, args: tool.arguments }
      fake.calls.push(call)
      const connection = find(connector.id, owner)
      if (!connection) throw new VaultError("NOT_CONNECTED", "Nobody is signed in.")
      if (connection.state !== "connected") throw new VaultError("EXPIRED", "The sign-in has ended.")
      return fake.answer(call, options)
    },
  }
  const answer = fake.answer

  beforeEach(async () => {
    held.length = 0
    apps.length = 0
    pending.clear()
    started = 0
    Object.assign(fake, { calls: [], answer, tools: null, listing: () => {}, arriving: async () => {}, disconnected: [], forgotten: [], redirects: [] })
    installConnectionsDirectory(directory)
    await initConnectionStore(dir())
    await __useVaultForTest(vault)
    setServerPort(1)
    if (publicUrl === null) delete process.env.COGPIT_PUBLIC_URL
    else process.env.COGPIT_PUBLIC_URL = publicUrl
  })
  afterEach(async () => {
    await flushConnectionStore()
    await __useVaultForTest(null)
    closeConnectionStore()
    __resetActorsForTest()
    __resetLaunchesForTest()
    __resetStartLinksForTest()
    __resetHostPromptsForTest()
    installConnectionsDirectory(null)
    resetServerPortForTest()
    delete process.env.COGPIT_PUBLIC_URL
  })
  return fake
}

/** `slug` is what agents know it by; the name people read is Tasks unless given. */
export async function connector(changes: Partial<Omit<Connector, "id" | "createdAt">> = {}): Promise<Connector> {
  const { slug = "tasks", name = "Tasks", ...rest } = changes
  const added = await addConnector({
    name: slug,
    description: "",
    presetId: null,
    kind: "personal",
    audience: { everyone: true },
    tools: { mode: "all" },
    services: [{ slug: "tasks", label: "Tasks", url: "https://tasks.example/mcp" }],
    auth: { type: "oauth", appId: null, scopes: [] },
    enabled: true,
    createdBy: "u_admin",
    ...rest,
  })
  if (!added) throw new Error("The store is full")
  return (await changeConnector(added.id, (current) => ({ ...current, name })))!
}
