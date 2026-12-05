import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmod, open } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { syncDirectory } from "../../lib/diskSync"
import { replaceAll } from "../../lib/serialQueue"
import { ensureOwnerOnlyDir, loadOwnerOnlyStore, parseStoreJson, readIfPresent, StoreLoadError } from "../../lib/ownerOnlyStore"
import { createSnapshotWriter } from "../../lib/snapshotWriter"
import { VaultError, type CredentialOwner } from "./types"

/**
 * Every login, sign-in app and registered client, in one file encrypted with
 * the key beside it: a copied or backed up `credentials.json` says nothing
 * without `key`. A file that cannot be opened stops the vault rather than
 * starting it empty.
 */

const CREDENTIALS_FILE = "credentials.json"
const KEY_FILE = "key"
const FORMAT = "cogpit-vault"
const VERSION = 1
const ASSOCIATED_DATA = Buffer.from(`${FORMAT}:${VERSION}`)
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

// ── What is kept ───────────────────────────────────────────────────

const ownerSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("user"), userId: z.string().min(1) }),
  z.strictObject({ type: z.literal("team") }),
])
const providerSchema = z.enum(["google", "slack"]).nullable()
const authMethodSchema = z.enum(["client_secret_basic", "client_secret_post", "none"])

/**
 * The OAuth client a login belongs to. An app's secret stays with the app, so
 * replacing it there is enough. A sign-in service's stays with the service at
 * `url`, which renews the login.
 */
const grantClientSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("app"), appId: z.string(), clientId: z.string() }),
  z.object({ type: z.literal("registered"), clientId: z.string(), clientSecret: z.string().nullable() }),
  z.object({ type: z.literal("service"), url: z.string(), clientId: z.string() }),
])

const grantSchema = z.object({
  type: z.literal("oauth"),
  accessToken: z.string(),
  refreshToken: z.string().nullable(),
  expiresAt: z.number().nullable(),
  scopes: z.array(z.string()),
  client: grantClientSchema,
  provider: providerSchema,
  issuer: z.string(),
  // Kept as they were at sign-in, so a refresh token only ever goes back to where it came from.
  tokenEndpoint: z.string(),
  revocationEndpoint: z.string().nullable(),
  authMethod: authMethodSchema,
  resources: z.array(z.string()),
})

const credentialSchema = z.object({
  /** New at every sign-in: what belongs to an earlier one never touches this one. */
  id: z.string(),
  connectorId: z.string(),
  owner: ownerSchema,
  account: z.string().nullable(),
  connectedAt: z.number(),
  state: z.enum(["connected", "expired"]),
  problem: z.string().nullable(),
  /** The only addresses this login may be sent to. */
  urls: z.array(z.string()),
  login: z.discriminatedUnion("type", [
    grantSchema,
    z.object({ type: z.literal("key"), header: z.string(), prefix: z.string(), key: z.string() }),
    z.object({ type: z.literal("none") }),
  ]),
})

const appSchema = z.object({
  id: z.string(),
  provider: providerSchema,
  label: z.string(),
  clientId: z.string(),
  clientSecret: z.string().nullable(),
  /** The sign-in this app's secret was first sent to. It goes nowhere else after that. */
  issuer: z.string().nullable(),
})

/** Cogpit as a service registered it, for one redirect address. */
const registrationSchema = z.object({
  issuer: z.string(),
  redirectUri: z.string(),
  clientId: z.string(),
  clientSecret: z.string().nullable(),
  authMethod: authMethodSchema,
  createdAt: z.number(),
  expiresAt: z.number().nullable(),
})

const documentSchema = z.object({
  credentials: z.array(credentialSchema),
  apps: z.array(appSchema),
  registrations: z.array(registrationSchema),
})

export type AuthMethod = z.infer<typeof authMethodSchema>
export type GrantClient = z.infer<typeof grantClientSchema>
export type Grant = z.infer<typeof grantSchema>
export type Credential = z.infer<typeof credentialSchema>
export type AppRecord = z.infer<typeof appSchema>
export type Registration = z.infer<typeof registrationSchema>
type Document = z.infer<typeof documentSchema>

// ── The file ───────────────────────────────────────────────────────

const envelopeSchema = z.object({
  format: z.literal(FORMAT),
  version: z.literal(VERSION),
  iv: z.base64(),
  tag: z.base64(),
  data: z.base64(),
})

function encrypt(text: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(ASSOCIATED_DATA)
  const data = Buffer.concat([cipher.update(text, "utf-8"), cipher.final()])
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  })
}

function decrypt(raw: string, key: Buffer): string {
  const envelope = envelopeSchema.safeParse(parseStoreJson(raw))
  if (!envelope.success) throw new Error("it is not a vault file this version of Cogpit can read")
  const iv = Buffer.from(envelope.data.iv, "base64")
  const tag = Buffer.from(envelope.data.tag, "base64")
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(ASSOCIATED_DATA)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(envelope.data.data, "base64")), decipher.final()]).toString("utf-8")
  } catch {
    throw new Error("it was changed, or was not written with the key beside it")
  }
}

function parseDocument(raw: string | null, key: Buffer): Document {
  if (raw === null) return { credentials: [], apps: [], registrations: [] }
  // Zod's message would name values; the file's are secrets.
  const document = documentSchema.safeParse(parseStoreJson(decrypt(raw, key)))
  if (!document.success) throw new Error("its contents are not what this version of Cogpit keeps")
  return document.data
}

async function createKey(path: string, dir: string): Promise<Buffer> {
  const key = randomBytes(KEY_BYTES)
  const handle = await open(path, "wx", 0o600)
  try {
    await handle.writeFile(key)
    await handle.datasync()
  } finally {
    await handle.close()
  }
  await syncDirectory(dir)
  return key
}

/** The key, created only while there is nothing it would have to open. */
async function loadKey(dir: string): Promise<Buffer> {
  const path = join(dir, KEY_FILE)
  try {
    const key = await readIfPresent(path)
    if (key === null) {
      if (await readIfPresent(join(dir, CREDENTIALS_FILE)) !== null) {
        throw new Error(`it is missing, and ${CREDENTIALS_FILE} cannot be opened without it`)
      }
      return await createKey(path, dir)
    }
    if (key.length !== KEY_BYTES) throw new Error(`it must hold exactly ${KEY_BYTES} bytes`)
    if (process.platform !== "win32") await chmod(path, 0o600)
    return key
  } catch (error) {
    throw new StoreLoadError(path, error instanceof Error ? error.message : String(error), { cause: error })
  }
}

// ── The store ──────────────────────────────────────────────────────

export interface SecretStore {
  /** Rejects when the store exists but cannot be opened. */
  open(): Promise<void>
  /** Writes what is still pending. */
  close(): Promise<void>

  credentials(): Credential[]
  credential(connectorId: string, owner: CredentialOwner): Credential | null
  credentialById(id: string): Credential | null
  /** In place of the owner's earlier one, which it resolves, once written. `check` throws to keep things as they are, up to that point. */
  saveCredential(credential: Credential, check: () => void): Promise<Credential | null>
  /** Takes effect at once, whether or not the disk keeps up: the service has already changed the login. False when it is gone. */
  changeCredential(id: string, change: Partial<Pick<Credential, "state" | "problem" | "login">>): Promise<boolean>
  /** Takes effect at once, whether or not the disk keeps up. */
  removeCredentials(ids: readonly string[]): Promise<void>

  apps(): AppRecord[]
  app(id: string): AppRecord | null
  saveApp(app: Omit<AppRecord, "clientSecret" | "issuer"> & { clientSecret?: string }): Promise<AppRecord>
  /** Ties this client of an app to one sign-in, unless it is tied to one already. Rejects when that could not be written. */
  bindApp(id: string, clientId: string, issuer: string): Promise<void>
  removeApp(id: string): Promise<void>

  registration(issuer: string, redirectUri: string): Registration | null
  saveRegistration(registration: Registration): Promise<void>
  /** The service no longer knows this client. */
  dropRegistration(clientId: string): Promise<void>
}

function ownerKey(connectorId: string, owner: CredentialOwner): string {
  return JSON.stringify(owner.type === "user" ? [connectorId, owner.userId] : [connectorId])
}

function registrationKey({ issuer, redirectUri }: Pick<Registration, "issuer" | "redirectUri">): string {
  return JSON.stringify([issuer, redirectUri])
}

export function createSecretStore(dir: string): SecretStore {
  /** By connector and owner: each owner has one login per connector. */
  const credentials = new Map<string, Credential>()
  const apps = new Map<string, AppRecord>()
  const registrations = new Map<string, Registration>()
  let key: Buffer | null = null

  function serialize(document: Document): string {
    if (!key) throw new Error("The vault is not open")
    return encrypt(JSON.stringify(document), key)
  }

  function contents(changes: { credential?: Credential; app?: AppRecord; registration?: Registration } = {}): Document {
    const withChange = <T>(kept: ReadonlyMap<string, T>, keyOf: (value: T) => string, changed: T | undefined) => (
      [...(changed === undefined ? kept : new Map(kept).set(keyOf(changed), changed)).values()]
    )
    return {
      credentials: withChange(credentials, (credential) => ownerKey(credential.connectorId, credential.owner), changes.credential),
      apps: withChange(apps, (app) => app.id, changes.app),
      registrations: withChange(registrations, registrationKey, changes.registration),
    }
  }

  const writer = createSnapshotWriter("connections vault", () => serialize(contents()))

  function credentialById(id: string): Credential | null {
    for (const credential of credentials.values()) if (credential.id === id) return credential
    return null
  }

  function replace(credential: Credential): void {
    credentials.set(ownerKey(credential.connectorId, credential.owner), credential)
  }

  return {
    async open() {
      await ensureOwnerOnlyDir(dir)
      const loadedKey = await loadKey(dir)
      const { value: document, ...file } = await loadOwnerOnlyStore(dir, CREDENTIALS_FILE, (raw) => parseDocument(raw, loadedKey))
      key = loadedKey
      writer.attach(file)
      replaceAll(credentials, new Map(document.credentials.map((entry) => [ownerKey(entry.connectorId, entry.owner), entry])))
      replaceAll(apps, new Map(document.apps.map((entry) => [entry.id, entry])))
      replaceAll(registrations, new Map(document.registrations.map((entry) => [registrationKey(entry), entry])))
    },
    async close() {
      await writer.flush()
      writer.attach(null)
    },

    credentials: () => [...credentials.values()],
    credential: (connectorId, owner) => credentials.get(ownerKey(connectorId, owner)) ?? null,
    credentialById,
    async saveCredential(credential, check) {
      let earlier: Credential | null = null
      await writer.writeAhead(() => {
        check()
        return {
          content: serialize(contents({ credential })),
          apply: () => {
            check()
            earlier = credentials.get(ownerKey(credential.connectorId, credential.owner)) ?? null
            replace(credential)
          },
        }
      })
      return earlier
    },
    async changeCredential(id, change) {
      const current = credentialById(id)
      if (!current) return false
      replace({ ...current, ...change })
      await writer.changed()
      return true
    },
    async removeCredentials(ids) {
      const removed = new Set(ids)
      for (const [entry, { id }] of credentials) if (removed.has(id)) credentials.delete(entry)
      await writer.changed()
    },

    apps: () => [...apps.values()],
    app: (id) => apps.get(id) ?? null,
    async saveApp({ clientSecret, ...app }) {
      function changed(current: AppRecord | undefined): AppRecord {
        const kept = clientSecret === undefined ? current?.clientSecret ?? null : null
        // A kept secret still goes only where it already went, whatever else the app is changed to.
        if (kept !== null && current?.provider !== app.provider) {
          throw new VaultError("BAD_REQUEST", "Enter the client secret again to change what the app signs in to.")
        }
        return {
          ...app,
          clientSecret: kept ?? (clientSecret || null),
          issuer: kept !== null || current?.clientId === app.clientId ? current?.issuer ?? null : null,
        }
      }

      let saved = changed(apps.get(app.id))
      await writer.writeAhead(() => ({
        content: serialize(contents({ app: changed(apps.get(app.id)) })),
        apply: () => {
          // Again, from what it is by now: its secret may have been removed while this was written.
          saved = changed(apps.get(app.id))
          apps.set(saved.id, saved)
        },
      }))
      return saved
    },
    async bindApp(id, clientId, issuer) {
      function bound(): AppRecord | null {
        const current = apps.get(id)
        return current && current.clientId === clientId && current.issuer === null ? { ...current, issuer } : null
      }

      await writer.writeAhead(() => {
        const app = bound()
        return app && {
          content: serialize(contents({ app })),
          apply: () => {
            const now = bound()
            if (now) apps.set(id, now)
          },
        }
      })
    },
    async removeApp(id) {
      if (!apps.delete(id)) return
      await writer.changed()
    },

    registration: (issuer, redirectUri) => registrations.get(registrationKey({ issuer, redirectUri })) ?? null,
    async saveRegistration(registration) {
      await writer.writeAhead(() => ({
        content: serialize(contents({ registration })),
        apply: () => void registrations.set(registrationKey(registration), registration),
      }))
    },
    async dropRegistration(clientId) {
      const dropped = [...registrations].filter(([, registration]) => registration.clientId === clientId)
      if (dropped.length === 0) return
      for (const [entry] of dropped) registrations.delete(entry)
      await writer.changed()
    },
  }
}
