// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

import { StoreLoadError } from "../../lib/ownerOnlyStore"
import { createSecretStore, type Credential, type SecretStore } from "../../connections/vault/secrets"
import { createToolLists } from "../../connections/vault/toolLists"
import { eventually, temporaryDir } from "./vaultFixture"

const disk = vi.hoisted(() => ({ failing: false, writes: 0 }))

vi.mock("../../atomicJsonFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../atomicJsonFile")>()
  return {
    ...actual,
    writeOwnerOnlyText: async (...args: Parameters<typeof actual.writeOwnerOnlyText>) => {
      if (disk.failing) throw new Error("disk full")
      disk.writes += 1
      return actual.writeOwnerOnlyText(...args)
    },
  }
})

const POSIX_MODES_UNSUPPORTED = process.platform === "win32"

function credential(fields: Partial<Credential> = {}): Credential {
  return {
    id: "cred-1",
    connectorId: "c1",
    owner: { type: "user", userId: "u1" },
    account: "dana@example.com",
    connectedAt: 1,
    state: "connected",
    problem: null,
    urls: ["https://mcp.example.com/mcp"],
    login: { type: "key", header: "authorization", prefix: "Bearer ", key: "super-secret-key" },
    ...fields,
  }
}

async function openStore(dir: string): Promise<SecretStore> {
  const store = createSecretStore(dir)
  await store.open()
  return store
}

const yes = () => true

describe("the encrypted store", () => {
  it("keeps logins, apps and registrations across a restart, none of them readable on disk", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveCredential(credential(), yes)
    await store.saveCredential(credential({ id: "cred-2", owner: { type: "team" } }), yes)
    await store.saveApp({ id: "google", provider: "google", label: "Google", clientId: "client-id", clientSecret: "app-secret-value" })
    await store.saveRegistration({
      issuer: "https://as.example.com", redirectUri: "https://cogpit.example.com/cb", clientId: "registered-client",
      clientSecret: "registered-secret", authMethod: "client_secret_post", createdAt: 5, expiresAt: null,
    })
    await store.close()

    const reopened = await openStore(dir)
    expect(reopened.credential("c1", { type: "user", userId: "u1" })).toEqual(credential())
    expect(reopened.credential("c1", { type: "team" })?.id).toBe("cred-2")
    expect(reopened.credential("c1", { type: "user", userId: "u2" })).toBeNull()
    expect(reopened.app("google")?.clientSecret).toBe("app-secret-value")
    expect(reopened.registration("https://as.example.com", "https://cogpit.example.com/cb")?.clientId).toBe("registered-client")

    const onDisk = await readFile(join(dir, "credentials.json"), "utf-8")
    for (const secret of ["super-secret-key", "dana@example.com", "app-secret-value", "registered-secret"]) {
      expect(onDisk).not.toContain(secret)
    }
  })

  it("encrypts every write with a new IV", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    const ivs = new Set<string>()
    for (const round of [1, 2, 3]) {
      await store.saveCredential(credential({ connectedAt: round }), yes)
      ivs.add((JSON.parse(await readFile(join(dir, "credentials.json"), "utf-8")) as { iv: string }).iv)
    }
    expect(ivs.size).toBe(3)
  })

  it.skipIf(POSIX_MODES_UNSUPPORTED)("keeps the directory 0700 and its files 0600", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveCredential(credential(), yes)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(join(dir, "key"))).mode & 0o777).toBe(0o600)
    expect((await stat(join(dir, "credentials.json"))).mode & 0o777).toBe(0o600)
    expect((await readFile(join(dir, "key"))).length).toBe(32)
  })

  it("refuses to open logins whose key is gone, and does not make a new one", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveCredential(credential(), yes)
    await unlink(join(dir, "key"))

    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await expect(stat(join(dir, "key"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses another key, a key of another size, changed ciphertext and text that is not a vault file", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveCredential(credential(), yes)
    const file = join(dir, "credentials.json")
    const key = await readFile(join(dir, "key"))
    const written = await readFile(file, "utf-8")

    await writeFile(join(dir, "key"), randomBytes(32))
    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await writeFile(join(dir, "key"), randomBytes(16))
    await expect(openStore(dir)).rejects.toThrow(/exactly 32 bytes/)
    await writeFile(join(dir, "key"), key)

    const envelope = JSON.parse(written) as { data: string; tag: string; version: number }
    const bytes = Buffer.from(envelope.data, "base64")
    bytes[0] ^= 1
    await writeFile(file, JSON.stringify({ ...envelope, data: bytes.toString("base64") }))
    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await writeFile(file, JSON.stringify({ ...envelope, tag: Buffer.from(envelope.tag, "base64").subarray(0, 4).toString("base64") }))
    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await writeFile(file, JSON.stringify({ ...envelope, version: 2 }))
    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await writeFile(file, "")
    await expect(openStore(dir)).rejects.toThrow(StoreLoadError)
    await writeFile(file, "{ nope super-secret-key")
    const failure = await openStore(dir).catch((error: unknown) => error as Error)
    expect(failure).toBeInstanceOf(StoreLoadError)
    expect((failure as Error).message).not.toContain("super-secret-key")

    await writeFile(file, written)
    expect((await openStore(dir)).credentials()).toEqual([credential()])
  })

  it("puts a save in memory only once it is written", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    disk.failing = true
    try {
      await expect(store.saveCredential(credential(), yes)).rejects.toThrow("disk full")
      expect(store.credentials()).toEqual([])
    } finally {
      disk.failing = false
    }
    await store.saveCredential(credential(), yes)
    expect(store.credentials()).toEqual([credential()])
  })

  it("does not keep a save that stopped being wanted while it was written", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    const refuse = () => { throw new Error("not wanted") }
    const writes = disk.writes
    await expect(store.saveCredential(credential(), refuse)).rejects.toThrow("not wanted")
    expect(disk.writes).toBe(writes)

    expect(await store.saveCredential(credential(), yes)).toBeNull()
    let asked = 0
    const changesItsMind = () => {
      asked += 1
      if (asked === 2) throw new Error("not wanted any more")
    }
    await expect(store.saveCredential(credential({ id: "cred-9" }), changesItsMind)).rejects.toThrow("not wanted any more")
    expect(store.credentials()).toEqual([credential()])
    await store.close()
    expect((await openStore(dir)).credentials()).toEqual([credential()])
  })

  it("removes a login from memory at once while the disk fails, and from the disk once it works again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveCredential(credential(), yes)
    disk.failing = true
    const removed = store.removeCredentials(["cred-1"])
    expect(store.credentials()).toEqual([])
    await removed
    expect((await openStore(dir)).credentials()).toHaveLength(1)

    disk.failing = false
    const writes = disk.writes
    await eventually(() => disk.writes > writes)
    await store.close()
    expect((await openStore(dir)).credentials()).toEqual([])
  })

  it("changes only the login it was told to, and not one signed in again since", async () => {
    const store = await openStore(await temporaryDir())
    await store.saveCredential(credential(), yes)
    expect(await store.changeCredential("cred-1", { state: "expired", problem: "Over" })).toBe(true)
    expect(store.credentialById("cred-1")).toMatchObject({ state: "expired", problem: "Over" })
    expect(await store.saveCredential(credential({ id: "cred-9" }), yes)).toMatchObject({ id: "cred-1", state: "expired" })
    expect(await store.changeCredential("cred-1", { state: "expired" })).toBe(false)
    expect(store.credentials()).toEqual([credential({ id: "cred-9" })])
  })

  it("keeps an app's secret when it is left out, and drops it when emptied", async () => {
    const store = await openStore(await temporaryDir())
    const app = { id: "a1", provider: null, label: "Acme", clientId: "one" }
    await store.saveApp({ ...app, clientSecret: "secret" })
    expect(await store.saveApp({ ...app, label: "Acme Inc" })).toMatchObject({ label: "Acme Inc", clientSecret: "secret" })
    expect(await store.saveApp({ ...app, clientSecret: "" })).toMatchObject({ clientSecret: null })
    await store.removeApp("a1")
    expect(store.apps()).toEqual([])
  })

  it("keeps the sign-in an app is tied to while a change to it is being written", async () => {
    const store = await openStore(await temporaryDir())
    const app = { id: "a1", provider: null, label: "Acme", clientId: "one" }
    await store.saveApp({ ...app, clientSecret: "secret" })
    const binding = store.bindApp("a1", "one", "https://as.example.com")
    const saving = store.saveApp({ ...app, label: "Renamed" })
    await binding
    expect(await saving).toMatchObject({ label: "Renamed", issuer: "https://as.example.com" })
    await store.bindApp("a1", "one", "https://evil.example.com")
    await store.bindApp("a1", "another", "https://evil.example.com")
    expect(store.app("a1")).toMatchObject({ label: "Renamed", clientSecret: "secret", issuer: "https://as.example.com" })
  })

  it("ties an app to one sign-in, and only once that is on the disk", async () => {
    const dir = await temporaryDir()
    const store = await openStore(dir)
    await store.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "one", clientSecret: "secret" })
    disk.failing = true
    try {
      await expect(store.bindApp("a1", "one", "https://as.example.com")).rejects.toThrow("disk full")
      expect(store.app("a1")?.issuer).toBeNull()
    } finally {
      disk.failing = false
    }
    await Promise.all(["https://one.example.com", "https://two.example.com"].map((issuer) => store.bindApp("a1", "one", issuer)))
    expect(store.app("a1")?.issuer).toBe("https://one.example.com")
    expect((await openStore(dir)).app("a1")?.issuer).toBe("https://one.example.com")
  })

  it("does not bring an app back that was removed while it was being tied", async () => {
    const store = await openStore(await temporaryDir())
    await store.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "one", clientSecret: "secret" })
    const binding = store.bindApp("a1", "one", "https://as.example.com")
    await Promise.resolve()
    await Promise.all([store.removeApp("a1"), binding])
    expect(store.apps()).toEqual([])
  })

  it("lets a kept secret go nowhere it has not been, whatever else the app is changed to", async () => {
    const store = await openStore(await temporaryDir())
    const issuer = "https://as.example.com"
    const app = { id: "a1", provider: null, label: "Acme", clientId: "one" }
    await store.saveApp({ ...app, clientSecret: "secret" })
    await store.bindApp("a1", "one", issuer)
    expect(await store.saveApp({ ...app, clientId: "two" })).toMatchObject({ clientSecret: "secret", issuer })
    await expect(store.saveApp({ ...app, provider: "google" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(store.app("a1")).toMatchObject({ clientId: "two", provider: null, clientSecret: "secret", issuer })
    expect(await store.saveApp({ ...app, clientId: "two", clientSecret: "rotated" })).toMatchObject({ clientSecret: "rotated", issuer })
    expect(await store.saveApp({ ...app, clientId: "three", clientSecret: "another" })).toMatchObject({ issuer: null })
    expect(await store.saveApp({ ...app, provider: "google", clientId: "g", clientSecret: "s" })).toMatchObject({ provider: "google", issuer: null })
  })
})

describe("the tool lists", () => {
  const tool = { name: "echo", inputSchema: { type: "object" } }
  const URL_ONE = "https://mcp.example.com/mcp"
  const owner = { type: "user", userId: "u1" } as const
  const c1 = { id: "c1", sameTools: true }
  const c2 = { id: "c2", sameTools: true }

  it("keeps them across a restart, and starts empty from a file it cannot read", async () => {
    const dir = await temporaryDir()
    const lists = createToolLists(dir)
    await lists.open()
    lists.set(c1, URL_ONE, owner, [tool])
    lists.set(c2, URL_ONE, null, [tool])
    lists.forget("c2")
    await lists.close()

    const reopened = createToolLists(dir)
    await reopened.open()
    expect(reopened.get(c1, URL_ONE, null)).toEqual([tool])
    expect(reopened.get(c1, "https://other.example.com/mcp", null)).toBeNull()
    expect(reopened.get(c2, URL_ONE, null)).toBeNull()
    await reopened.close()

    vi.spyOn(console, "warn").mockImplementation(() => {})
    await writeFile(join(dir, "tools.json"), "{")
    const broken = createToolLists(dir)
    await broken.open()
    expect(broken.get(c1, URL_ONE, null)).toBeNull()
    await broken.close()
    await rm(join(dir, "tools.json"))
  })

  it("keeps a list that depends on who asks to its owner, and out of the file", async () => {
    const dir = await temporaryDir()
    const own = { id: "c1", sameTools: false }
    const other = { type: "user", userId: "u2" } as const
    const lists = createToolLists(dir)
    await lists.open()
    lists.set(own, URL_ONE, owner, [tool])
    expect(lists.get(own, URL_ONE, owner)).toEqual([tool])
    for (const asking of [other, { type: "team" } as const, null]) expect(lists.get(own, URL_ONE, asking)).toBeNull()

    const open = { name: "open", inputSchema: {} }
    lists.set(own, URL_ONE, null, [open])
    expect(lists.get(own, URL_ONE, owner)).toEqual([tool])
    expect(lists.get(own, URL_ONE, other)).toEqual([open])
    lists.forgetOwn((login) => login.owner.type === "user" && login.owner.userId === "u1")
    expect(lists.get(own, URL_ONE, owner)).toEqual([open])
    lists.set(own, URL_ONE, owner, [tool])
    await lists.close()
    expect(await readFile(join(dir, "tools.json"), "utf-8")).not.toContain("echo")
  })

  it("does not show a list asked with a login once its service's tools depend on who asks, or one that does not say", async () => {
    const dir = await temporaryDir()
    const lists = createToolLists(dir)
    await lists.open()
    lists.set(c1, URL_ONE, owner, [tool])
    expect(lists.get({ ...c1, sameTools: false }, URL_ONE, owner)).toBeNull()
    await lists.close()
    await writeFile(join(dir, "tools.json"), JSON.stringify([{ connectorId: "c1", url: URL_ONE, tools: [tool] }]))
    const older = createToolLists(dir)
    await older.open()
    expect(older.get(c1, URL_ONE, null)).toBeNull()
    await older.close()
  })
})
