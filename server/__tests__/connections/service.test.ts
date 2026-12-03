// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { installConnectionsDirectory } from "../../connections/directory"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { closeConnections, openConnections, statusOf } from "../../connections/service"
import type { CredentialOwner, StoredConnection, Vault } from "../../connections/vault/types"
import type * as Store from "../../connections/store"

const opened = vi.hoisted(() => ({ vault: null as unknown }))
const stored = vi.hoisted(() => ({ onDisk: true }))
vi.mock("../../connections/vault", () => ({ openVault: () => opened.vault }))
vi.mock("../../connections/store", async (importOriginal) => ({
  ...await importOriginal<typeof Store>(),
  listConnectors: () => [],
  wasOnDisk: () => stored.onDisk,
  connectorById: (id: string) => (id === "c" ? { id, kind: "personal", audience: { everyone: false, userIds: ["u_gone", "u_here"] } } : null),
}))

const SHARED = { type: "team" } as const
const login: StoredConnection = { connectorId: "c", owner: SHARED, state: "connected", account: "a@example.com", connectedAt: 1, problem: null }

function vaultThat(open: () => Promise<void>, held: StoredConnection[] = [login]): Vault {
  return {
    open,
    close: async () => {},
    connections: async () => [...held],
    apps: async () => [],
    disconnect: async (connectorId: string, owner: CredentialOwner) => {
      held.splice(0, held.length, ...held.filter((kept) => kept.connectorId !== connectorId || JSON.stringify(kept.owner) !== JSON.stringify(owner)))
    },
  } as unknown as Vault
}

// Everyone but u_gone, whose account was disabled.
beforeEach(() => installConnectionsDirectory({
  ...PERSONAL_CONNECTIONS,
  person: (userId) => (userId === "u_gone" ? null : { userId, username: userId, role: "member" }),
}))
afterEach(async () => {
  await closeConnections()
  installConnectionsDirectory(null)
})

describe("opening the vault at boot", () => {
  it("knows its logins, and ends the ones nobody may use any more", async () => {
    const left = (userId: string, connectorId = "c"): StoredConnection => ({ ...login, connectorId, owner: { type: "user", userId } })
    opened.vault = vaultThat(async () => {}, [login, left("u_gone"), left("u_here"), left("u_outside"), left("u_here", "removed")])
    await openConnections("/data")
    expect(statusOf("c", SHARED)).toMatchObject({ state: "connected", account: "a@example.com" })
    expect(statusOf("c", { type: "user", userId: "u_here" }).state).toBe("connected")
    for (const [connectorId, userId] of [["c", "u_gone"], ["c", "u_outside"], ["removed", "u_here"]] as const) {
      expect([connectorId, userId, statusOf(connectorId, { type: "user", userId }).state]).toEqual([connectorId, userId, "disconnected"])
    }
  })

  it("keeps every login while the list of connections is missing", async () => {
    stored.onDisk = false
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined)
    opened.vault = vaultThat(async () => {}, [login, { ...login, connectorId: "removed" }])
    await openConnections("/data")
    expect(statusOf("removed", SHARED).state).toBe("connected")
    expect(said).toHaveBeenCalledWith(expect.stringContaining("connections.json is missing"))
    stored.onDisk = true
    said.mockRestore()
  })

  it("stops boot for logins that cannot be read", async () => {
    opened.vault = vaultThat(async () => { throw new Error("it cannot be decrypted") })
    await expect(openConnections("/data")).rejects.toThrow("cannot be decrypted")
  })
})
