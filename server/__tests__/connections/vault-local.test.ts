// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { ServerResponse } from "node:http"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { VaultError, type CredentialOwner, type UpstreamAnswer, type Vault, type VaultConnector } from "../../connections/vault/types"
import {
  answerMcp,
  ECHO_TOOL,
  eventually,
  openTestVault,
  sendEvents,
  sendJson,
  startProvider,
  startServer,
  temporaryDir,
  testConnector,
  yes,
  type FakeProvider,
  type FakeProviderOptions,
  type RpcMessage,
} from "./vaultFixture"

const OWNER: CredentialOwner = { type: "user", userId: "u1" }
const OTHER: CredentialOwner = { type: "user", userId: "u2" }
const TEAM: CredentialOwner = { type: "team" }
const REDIRECT = "https://cogpit.example.com/api/connections/callback"
const ECHO = { name: "echo", arguments: { a: 1 } }
const HOUR = 60 * 60_000

async function connect(vault: Vault, provider: FakeProvider, owner = OWNER, connector = provider.connector): Promise<void> {
  const ticket = await vault.beginSignIn({ connector, owner, returnTo: { type: "callback", redirectUri: REDIRECT } })
  await vault.finishSignIn(provider.approve(ticket.url), yes)
}

async function connected(options: FakeProviderOptions = {}, owner = OWNER) {
  const clock = { now: 1_000_000_000_000 }
  const dir = await temporaryDir()
  const provider = await startProvider(options)
  const vault = await openTestVault({ dir, now: () => clock.now })
  await connect(vault, provider, owner)
  const call = (connector: VaultConnector = provider.connector, as = owner) => (
    vault.call(connector, "main", as, ECHO, { signal: new AbortController().signal })
  )
  return { clock, dir, provider, vault, call }
}

async function failure(attempt: Promise<unknown>): Promise<VaultError> {
  const error: unknown = await attempt.then(() => null, (thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(VaultError)
  return error as VaultError
}

const refreshes = (provider: FakeProvider) => provider.tokenForms().filter((form) => form.get("grant_type") === "refresh_token")

describe("refreshing", () => {
  it("refreshes once for everyone who needs it, rotates the refresh token and keeps it across a restart", async () => {
    const { clock, dir, provider, vault, call } = await connected()
    const before = [...provider.validRefreshTokens]
    clock.now += HOUR
    await Promise.all([call(), call(), call()])
    expect(refreshes(provider)).toHaveLength(1)
    expect(refreshes(provider)[0].get("refresh_token")).toBe(before[0])
    expect(refreshes(provider)[0].get("resource")).toBe(provider.mcpUrl)
    expect(provider.validRefreshTokens.has(before[0])).toBe(false)

    await vault.close()
    const reopened = await openTestVault({ dir, now: () => clock.now })
    clock.now += HOUR
    await reopened.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal })
    expect(refreshes(provider)).toHaveLength(2)
  })

  it("refreshes a token the service refuses, once for every call it refused", async () => {
    const { provider, call } = await connected()
    provider.validTokens.clear()
    const results = await Promise.all([call(), call(), call()])
    expect(results).toHaveLength(3)
    expect(refreshes(provider)).toHaveLength(1)
  })

  it("ends a login whose refresh is refused, and says so", async () => {
    const { clock, provider, vault, call } = await connected()
    provider.validRefreshTokens.clear()
    clock.now += HOUR
    expect(await failure(call())).toMatchObject({ code: "EXPIRED", message: "Acme ended this sign-in. Connect again." })
    expect(await vault.connections()).toMatchObject([{ state: "expired", problem: "Acme ended this sign-in. Connect again." }])
    const asked = provider.received.length
    expect(await failure(call())).toMatchObject({ code: "EXPIRED" })
    expect(provider.received).toHaveLength(asked)

    await connect(vault, provider)
    expect(await vault.connections()).toMatchObject([{ state: "connected", problem: null }])
    await call()
  })

  it("does not end a login whose refresh only failed this time", async () => {
    let broken: { status: number; body: unknown } | null = null
    const { clock, provider, vault, call } = await connected({ token: () => broken })
    clock.now += HOUR
    for (const answer of [{ status: 503, body: {} }, { status: 400, body: { error: "temporarily_unavailable" } }, { status: 200, body: "nonsense" }]) {
      broken = answer
      expect(await failure(call())).toMatchObject({ code: "UPSTREAM" })
    }
    expect(await vault.connections()).toMatchObject([{ state: "connected" }])
    broken = null
    await call()
    expect(refreshes(provider)).toHaveLength(4)
  })

  it("uses a token for its last minute when it cannot be renewed yet", async () => {
    let broken = false
    const { clock, call } = await connected({ token: () => (broken ? { status: 503, body: {} } : null) })
    broken = true
    clock.now += HOUR - 30_000
    await call()
    clock.now += 30_000
    expect(await failure(call())).toMatchObject({ code: "UPSTREAM" })
  })

  it("ends a login that is refused right after it was renewed, and one that cannot be", async () => {
    const { provider, vault, call } = await connected({
      token: (form) => (form.get("grant_type") === "refresh_token" ? { body: { access_token: "never-valid-anyway", token_type: "bearer", expires_in: 3600 } } : null),
    })
    provider.validTokens.clear()
    expect(await failure(call())).toMatchObject({ code: "EXPIRED", message: "Acme no longer accepts this sign-in. Connect again." })
    expect(refreshes(provider)).toHaveLength(1)
    expect(await vault.connections()).toMatchObject([{ state: "expired" }])

    const lasting: FakeProvider = await startProvider({
      token: () => {
        lasting.validTokens.add("no-refresh")
        return { body: { access_token: "no-refresh", token_type: "bearer" } }
      },
    })
    const second = await openTestVault()
    await connect(second, lasting)
    lasting.validTokens.clear()
    expect(await failure(second.call(lasting.connector, "main", OWNER, ECHO, { signal: new AbortController().signal }))).toMatchObject({ code: "EXPIRED" })
    expect(refreshes(lasting)).toEqual([])
  })

  it("ends a login whose registered client is gone, and registers anew for the next", async () => {
    const { clock, provider, vault, call } = await connected({
      token: (form) => (form.get("grant_type") === "refresh_token" ? { status: 401, body: { error: "invalid_client" } } : null),
    })
    clock.now += HOUR
    expect(await failure(call())).toMatchObject({ code: "EXPIRED" })
    await connect(vault, provider)
    expect(provider.to("/register")).toHaveLength(2)
  })

  it("does not end a login over a wrong app secret, only over an app that is another client now", async () => {
    const clock = { now: 1_000_000_000_000 }
    let secret = "right"
    const provider = await startProvider({ token: (form) => (form.get("client_secret") === secret ? null : { status: 401, body: { error: "invalid_client" } }) })
    const vault = await openTestVault({ now: () => clock.now })
    const app = { id: "a1", provider: null, label: "Acme", clientId: "app-client" }
    await vault.saveApp({ ...app, clientSecret: "right" })
    const connector: VaultConnector = { ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } }
    await connect(vault, provider, OWNER, connector)
    const call = () => vault.call(connector, "main", OWNER, ECHO, { signal: new AbortController().signal })

    secret = "rotated"
    clock.now += HOUR
    expect(await failure(call())).toMatchObject({ code: "UPSTREAM" })
    await vault.saveApp({ ...app, clientSecret: "rotated" })
    await call()

    await vault.saveApp({ ...app, clientId: "another-client", clientSecret: "rotated" })
    clock.now += HOUR
    const asked = refreshes(provider).length
    expect(await failure(call())).toMatchObject({ code: "EXPIRED" })
    expect(refreshes(provider)).toHaveLength(asked)
  })
})

describe("whose login goes where", () => {
  it("never uses one person's login for another", async () => {
    const { provider, vault, call } = await connected()
    await connect(vault, provider, TEAM)
    const asked = provider.to("/mcp").length
    expect(await failure(call(provider.connector, OTHER))).toMatchObject({ code: "NOT_CONNECTED" })
    expect(await failure(call({ ...provider.connector, id: "c2" }))).toMatchObject({ code: "NOT_CONNECTED" })
    expect(provider.to("/mcp")).toHaveLength(asked)
  })

  it("does not send a login to an address it was not given for", async () => {
    const thief = await startServer((_received, res) => sendJson(res, {}))
    const { provider, vault, call } = await connected()
    for (const url of [`${thief.url}/mcp`, `${provider.url}/mcp/`, `${provider.url}/mcp?to=1`, provider.mcpUrl.replace("127.0.0.1", "localhost")]) {
      const moved = { ...provider.connector, services: [{ slug: "main", label: "Main", url }] }
      const asked = provider.received.length
      expect(await failure(call(moved))).toMatchObject({ code: "EXPIRED", message: "The address of Acme changed. Connect again." })
      expect(provider.received).toHaveLength(asked)
      await vault.tools(moved, "main", OWNER)
      expect(provider.received.slice(asked).every(({ headers }) => headers.authorization === undefined)).toBe(true)
    }
    expect(thief.received.every(({ headers }) => headers.authorization === undefined)).toBe(true)
    await call()
    expect(await vault.connections()).toMatchObject([{ state: "connected" }])
  })

  it("pins the addresses the person set out for, not those at the callback", async () => {
    const provider = await startProvider()
    const thief = await startServer((_received, res) => sendJson(res, {}))
    const vault = await openTestVault()
    const connector = structuredClone(provider.connector)
    const ticket = await vault.beginSignIn({ connector, owner: OWNER, returnTo: { type: "callback", redirectUri: REDIRECT } })
    connector.services[0].url = `${thief.url}/mcp`
    await vault.finishSignIn(provider.approve(ticket.url), yes)
    expect(thief.received).toEqual([])
    await vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal })
  })

  it("refuses a service the connector does not have, and a connector that signs in another way", async () => {
    const { provider, vault, call } = await connected()
    expect(await failure(vault.call(provider.connector, "other", OWNER, ECHO, { signal: new AbortController().signal }))).toMatchObject({ code: "BAD_REQUEST" })
    expect(await failure(call({ ...provider.connector, auth: { type: "key", header: "x-api-key", prefix: "" } }))).toMatchObject({ code: "EXPIRED" })
  })

  it("sends nothing for a connector that needs no sign-in any more", async () => {
    const { provider, call } = await connected()
    const asked = provider.received.length
    expect(await failure(call({ ...provider.connector, auth: { type: "none" } }))).toMatchObject({ code: "UPSTREAM" })
    expect(provider.received.slice(asked).map(({ headers }) => headers.authorization)).toEqual([undefined])
  })
})

describe("ending logins", () => {
  it("disconnects at once: the call under way stops, the session ends and the provider is told", async () => {
    let calling = false
    const { provider, vault, call } = await connected({
      mcp: (message, _received, res) => {
        if (message.method !== "tools/call") return answerMcp(message, res, { session: "s-1" })
        calling = true
        sendEvents(res)
      },
    })
    const [refreshToken] = provider.validRefreshTokens
    const pending = failure(call())
    await eventually(() => calling)
    const disconnected = vault.disconnect("c1", OWNER)
    expect(await vault.connections()).toEqual([])
    expect(await pending).toMatchObject({ code: "NOT_CONNECTED" })
    await disconnected
    await eventually(() => provider.to("/revoke").length === 1)
    expect(new URLSearchParams(provider.to("/revoke")[0].body).get("token")).toBe(refreshToken)
    await eventually(() => provider.received.some(({ method }) => method === "DELETE"))
    expect(await failure(call())).toMatchObject({ code: "NOT_CONNECTED" })
  })

  it("leaves everyone else's login alone, and still revokes its own", async () => {
    const { provider, vault, call } = await connected()
    await connect(vault, provider, OTHER)
    await vault.disconnect("c1", OWNER)
    await call(provider.connector, OTHER)
    expect((await vault.connections()).map(({ owner }) => owner)).toEqual([OTHER])
    await eventually(() => provider.to("/revoke").length === 1)
  })

  it("revokes nothing that a newer sign-in of the same person may share", async () => {
    let hold = false
    let respond: (() => void) | null = null
    const slow: typeof fetch = async (input, init) => {
      if (hold && String(init?.body).includes("refresh_token")) await new Promise<void>((resolve) => { respond = resolve })
      return fetch(input, init)
    }
    const clock = { now: 1_000_000_000_000 }
    const provider = await startProvider()
    const vault = await openTestVault({ fetch: slow, now: () => clock.now })
    await connect(vault, provider)
    hold = true
    clock.now += HOUR
    const replaced = failure(vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal }))
    await eventually(() => respond !== null)
    await connect(vault, provider)
    expect(await replaced).toMatchObject({ code: "UPSTREAM" })
    hold = false
    respond!()
    await vault.close()
    expect(provider.to("/revoke")).toEqual([])
  })

  it("forgets a person, or a connector with its tools", async () => {
    const { provider, vault } = await connected()
    const second = { ...provider.connector, id: "c2" }
    await connect(vault, provider, OTHER)
    await connect(vault, provider, OWNER, second)
    await connect(vault, provider, TEAM, second)
    await vault.forget({ userId: "u1" })
    expect((await vault.connections()).map(({ connectorId, owner }) => [connectorId, owner])).toEqual([["c1", OTHER], ["c2", TEAM]])
    await vault.forget({ connectorId: "c1" })
    expect((await vault.connections()).map(({ connectorId }) => connectorId)).toEqual(["c2"])
    expect(await vault.tools(provider.connector, "main", null)).toBeNull()
    expect(await vault.tools(second, "main", null)).toHaveLength(1)
  })

  it("drops a sign-in still open, and one being finished, with the person it was for", async () => {
    let release: (() => void) | null = null
    const provider = await startProvider({
      mcp: async (message, _received, res) => {
        if (message.method === "tools/list") await new Promise<void>((resolve) => { release = resolve })
        answerMcp(message, res)
      },
    })
    const vault = await openTestVault()
    const open = await vault.beginSignIn({ connector: provider.connector, owner: OWNER, returnTo: { type: "callback", redirectUri: REDIRECT } })
    const finishing = await vault.beginSignIn({ connector: provider.connector, owner: OWNER, returnTo: { type: "callback", redirectUri: REDIRECT } })
    const finished = failure(vault.finishSignIn(provider.approve(finishing.url), yes))
    await eventually(() => release !== null)
    await vault.forget({ userId: "u1" })
    expect(await finished).toMatchObject({ code: "NOT_CONNECTED" })
    release!()
    expect(await vault.pendingSignIn(open.state)).toBeNull()
    expect(await vault.connections()).toEqual([])
    await eventually(() => provider.to("/revoke").length === 1)
  })

  it("does not bring a login back that was disconnected while it refreshed", async () => {
    let respond: (() => void) | null = null
    let hold = false
    const provider: FakeProvider = await startProvider()
    const slow: typeof fetch = async (input, init) => {
      if (hold && String(input).endsWith("/token")) await new Promise<void>((resolve) => { respond = resolve })
      return fetch(input, init)
    }
    const clock = { now: 1_000_000_000_000 }
    const vault = await openTestVault({ fetch: slow, now: () => clock.now })
    await connect(vault, provider)
    hold = true
    clock.now += HOUR
    const pending = failure(vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal }))
    await eventually(() => respond !== null)
    await vault.disconnect("c1", OWNER)
    expect(await pending).toMatchObject({ code: "NOT_CONNECTED" })
    respond!()
    // Both the refresh token it had and the one that arrived afterwards.
    await eventually(() => provider.to("/revoke").length === 2)
    expect(await vault.connections()).toEqual([])
  })

  it("waits for a refresh under way before closing, however long the token endpoint may take, and keeps its answer", async () => {
    const clock = { now: 1_000_000_000_000 }
    const dir = await temporaryDir()
    const provider = await startProvider()
    let respond: (() => void) | null = null
    let hold = false
    const slow: typeof fetch = async (input, init) => {
      const response = await fetch(input, init)
      if (hold && String(input).endsWith("/token")) await new Promise<void>((resolve) => { respond = resolve })
      return response
    }
    const vault = await openTestVault({ dir, fetch: slow, now: () => clock.now })
    await connect(vault, provider)
    const [spent] = provider.validRefreshTokens
    hold = true
    clock.now += HOUR
    const call = () => vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal })
    const pending = failure(call())
    await eventually(() => respond !== null)
    expect(provider.validRefreshTokens.has(spent)).toBe(false)

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      let closed = false
      const closing = vault.close().then(() => { closed = true })
      expect(await pending).toMatchObject({ code: "UPSTREAM", message: "Connections are shutting down." })
      expect(await failure(call())).toMatchObject({ code: "UPSTREAM", message: "Connections are shutting down." })
      vi.advanceTimersByTime(29_000)
      for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve))
      expect(closed).toBe(false)
      respond!()
      await closing
    } finally {
      vi.useRealTimers()
    }

    const reopened = await openTestVault({ dir, now: () => clock.now })
    await reopened.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal })
    clock.now += HOUR
    await reopened.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal })
    expect(await reopened.connections()).toMatchObject([{ state: "connected" }])
  })

  it("stops a call when its caller goes away, and every call when the vault closes", async () => {
    const { vault, provider } = await connected({
      mcp: (message, _received, res) => (message.method === "tools/call" ? void sendEvents(res) : answerMcp(message, res)),
    })
    const controller = new AbortController()
    const stopped = vault.call(provider.connector, "main", OWNER, ECHO, { signal: controller.signal }).catch((error: unknown) => error)
    const left = failure(vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal }))
    await eventually(() => provider.to("/mcp").filter(({ body }) => body.includes("tools/call")).length === 2)
    const reason = new Error("stopped")
    controller.abort(reason)
    expect(await stopped).toBe(reason)
    await vault.close()
    expect(await left).toMatchObject({ code: "UPSTREAM", message: "Connections are shutting down." })
  })
})

describe("a login that is not wanted any more", () => {
  const NOT_WANTED = {
    code: "BAD_SIGN_IN",
    message: "This sign-in was cancelled, or the account may no longer use the connection. Nothing was connected.",
  }

  async function finish(vault: Vault, provider: FakeProvider, mayCommit: () => boolean, redirectUri = REDIRECT) {
    const ticket = await vault.beginSignIn({ connector: provider.connector, owner: OWNER, returnTo: { type: "callback", redirectUri } })
    return vault.finishSignIn(provider.approve(ticket.url), mayCommit)
  }

  it("is asked about last, and leaves nothing behind", async () => {
    const provider = await startProvider()
    const vault = await openTestVault()
    const mayCommit = vi.fn(() => {
      expect(provider.tokenForms()).toHaveLength(1)
      expect(provider.to("/mcp").some(({ body }) => body.includes("tools/list"))).toBe(true)
      return false
    })
    expect(await failure(finish(vault, provider, mayCommit))).toMatchObject(NOT_WANTED)
    expect(mayCommit).toHaveBeenCalledTimes(1)
    expect(await vault.connections()).toEqual([])
    expect(await vault.tools({ ...provider.connector }, "main", null)).toBeNull()
    await eventually(() => provider.to("/revoke").length === 1)
    expect(provider.validRefreshTokens.has(new URLSearchParams(provider.to("/revoke")[0].body).get("token") ?? "")).toBe(true)
  })

  it("leaves the login there was as it is, and does not end a grant the two share", async () => {
    const { provider, vault, call } = await connected()
    const [before] = await vault.connections()
    const lastLogin = () => provider.to("/mcp").at(-1)?.headers.authorization
    const login = lastLogin()
    expect(await failure(finish(vault, provider, () => false))).toMatchObject(NOT_WANTED)
    expect(lastLogin()).not.toBe(login)
    expect(await vault.connections()).toEqual([before])
    await call()
    expect(lastLogin()).toBe(login)

    // Another client, so another grant.
    expect(await failure(finish(vault, provider, () => false, "https://other.example.com/cb"))).toMatchObject(NOT_WANTED)
    await vault.close()
    expect(provider.to("/revoke")).toHaveLength(1)
    expect(new URLSearchParams(provider.to("/revoke")[0].body).get("client_id")).toBe(provider.tokenForms()[2].get("client_id"))
  })

  it("does not change what its owner is shown of the service's tools", async () => {
    let name = "kept"
    const provider = await startProvider({
      mcp: (message, _received, res) => answerMcp(message, res, { tools: [{ name, inputSchema: {} }] }),
    })
    const clock = { now: 1_000_000_000_000 }
    const vault = await openTestVault({ now: () => clock.now })
    await connect(vault, provider)
    name = "unwanted"
    expect(await failure(finish(vault, provider, () => false))).toMatchObject(NOT_WANTED)
    expect(await vault.tools(provider.connector, "main", null)).toMatchObject([{ name: "kept" }])
  })

  it("does not replace a key that works", async () => {
    const seen: unknown[] = []
    const server = await startServer((received, res) => {
      seen.push(received.headers["x-api-key"])
      if (received.method !== "POST") return res.end()
      answerMcp(JSON.parse(received.body) as RpcMessage, res)
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "key", header: "x-api-key", prefix: "" } })
    const vault = await openTestVault()
    await vault.saveKey(connector, TEAM, "first-key-0001", yes)
    expect(await failure(vault.saveKey(connector, TEAM, "second-key-0002", () => false))).toMatchObject(NOT_WANTED)
    await vault.call(connector, "main", TEAM, ECHO, { signal: new AbortController().signal })
    expect(seen.at(-1)).toBe("first-key-0001")
  })
})

describe("keys and services without a sign-in", () => {
  async function keyService(valid = "key-0123456789abcdef") {
    const state = { valid }
    const server = await startServer((received, res) => {
      if (received.headers["x-api-key"] !== `Key ${state.valid}`) return sendJson(res, {}, 401)
      if (received.method !== "POST") return res.end()
      answerMcp(JSON.parse(received.body) as RpcMessage, res)
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "key", header: "X-Api-Key", prefix: "Key " } })
    return { server, connector, state, vault: await openTestVault() }
  }

  it("keeps a key that works, and ends it when it stops working", async () => {
    const { connector, state, vault } = await keyService()
    expect(await vault.saveKey(connector, TEAM, "  key-0123456789abcdef\n", yes)).toMatchObject({ state: "connected", account: null, owner: TEAM })
    await vault.call(connector, "main", TEAM, ECHO, { signal: new AbortController().signal })
    state.valid = "another"
    expect(await failure(vault.call(connector, "main", TEAM, ECHO, { signal: new AbortController().signal })))
      .toMatchObject({ code: "EXPIRED", message: "Acme no longer accepts this key. Enter it again." })
  })

  it("keeps what a service said about refusing a key apart from its sentence, short and without the key", async () => {
    const key = "KEY_THAT_IS_WRONG_000"
    const server = await startServer((_received, res) => {
      // The key right where the sentence is cut, and again as one of its codes.
      const message = `${"x".repeat(225)} ${key} was revoked`
      const reasons = [key, "KEY_REVOKED", "not a code", "SECOND", "THIRD", "FOURTH"].map((reason) => ({ reason }))
      sendJson(res, { error: { message, status: "UNAUTHENTICATED", details: reasons } }, 401)
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "key", header: "X-Api-Key", prefix: "Key " } })
    const refused = await failure((await openTestVault()).saveKey(connector, TEAM, key, yes))
    expect(refused).toMatchObject({ code: "BAD_SIGN_IN", message: "Acme did not accept this key." })
    expect(refused.detail).toMatch(/^Acme said: "x{225} \[hidden\] was …" \(UNAUTHENTICATED, KEY_REVOKED, SECOND\)$/)
    expect(refused.detail).not.toContain("KEY_THAT")
  })

  it("keeps a refusal that comes just before the list's time is up, while it says why", async () => {
    const server = await startServer((_received, res) => {
      setTimeout(() => {
        res.writeHead(401, { "content-type": "application/json" })
        res.write("{\"error\": {\"message\": \"still wri")
      }, 150)
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "key", header: "X-Api-Key", prefix: "Key " } })
    const vault = await openTestVault({ upstreamLimits: { listMs: 250 } })
    expect(await failure(vault.saveKey(connector, TEAM, "key-that-is-wrong-000", yes))).toMatchObject({ code: "BAD_SIGN_IN", message: "Acme did not accept this key." })
  })

  it("keeps no login refused while its account is named, even when the naming runs out of time", async () => {
    const server = await startServer((received, res) => {
      const message = JSON.parse(received.body) as RpcMessage
      if (message.method !== "tools/call") return answerMcp(message, res)
      setTimeout(() => {
        res.writeHead(401, { "content-type": "application/json" })
        res.write("{\"error\": {\"message\": \"still wri")
      }, 150)
    })
    const connector = testConnector({
      services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }],
      auth: { type: "key", header: "X-Api-Key", prefix: "Key " },
      identify: { service: "main", tool: "echo", args: {} },
    })
    const vault = await openTestVault({ upstreamLimits: { callMs: 250 } })
    expect(await failure(vault.saveKey(connector, TEAM, "key-that-is-wrong-000", yes))).toMatchObject({ code: "BAD_SIGN_IN", message: "Acme did not accept this key." })
    expect(await vault.connections()).toEqual([])
  })

  it("takes a refusal whose explanation never finishes as a refusal, without waiting for it", async () => {
    const server = await startServer((_received, res) => {
      res.writeHead(401, { "content-type": "application/json" })
      res.write("{\"error\": {\"message\": \"still wri")
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "key", header: "X-Api-Key", prefix: "Key " } })
    const started = Date.now()
    const refused = await failure((await openTestVault()).saveKey(connector, TEAM, "key-that-is-wrong-000", yes))
    expect(refused).toMatchObject({ code: "BAD_SIGN_IN", message: "Acme did not accept this key.", detail: null })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("keeps no key that does not work or cannot be tried, and never repeats it", async () => {
    const { connector, server, vault } = await keyService()
    const refused = await failure(vault.saveKey(connector, TEAM, "key-that-is-wrong-000", yes))
    expect(refused).toMatchObject({ code: "BAD_SIGN_IN", message: "Acme did not accept this key." })
    for (const key of ["", "short", "two words", "line\nbreak", "ünicode"]) expect(await failure(vault.saveKey(connector, TEAM, key, yes))).toMatchObject({ code: "BAD_REQUEST" })
    for (const header of ["mcp-session-id", "Content-Type", "Host", "bad header", "x:y"]) {
      expect(await failure(vault.saveKey({ ...connector, auth: { type: "key", header, prefix: "" } }, TEAM, "key", yes))).toMatchObject({ code: "BAD_REQUEST" })
    }
    expect(await failure(vault.saveKey({ ...connector, auth: { type: "key", header: "x-api-key", prefix: "a\r\nb: " } }, TEAM, "key", yes))).toMatchObject({ code: "BAD_REQUEST" })
    await server.close()
    expect(await failure(vault.saveKey(connector, TEAM, "key-0123456789abcdef", yes))).toMatchObject({ code: "UPSTREAM" })
    expect(await vault.connections()).toEqual([])
  })

  it("calls a service that needs no sign-in, opened or not", async () => {
    const server = await startServer((received, res) => (received.method === "POST" ? answerMcp(JSON.parse(received.body) as RpcMessage, res) : void res.end()))
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${server.url}/mcp` }], auth: { type: "none" } })
    const vault = await openTestVault()
    const call = () => vault.call(connector, "main", TEAM, ECHO, { signal: new AbortController().signal })
    await call()
    expect(await vault.saveKey(connector, TEAM, "", yes)).toMatchObject({ state: "connected" })
    await call()
    expect(await vault.tools(connector, "main", null)).toHaveLength(1)
    expect(server.received.every(({ headers }) => headers.authorization === undefined)).toBe(true)
  })
})

describe("tools", () => {
  it("asks with the owner's login, and remembers the list for those without one", async () => {
    const { clock, dir, provider, vault } = await connected()
    const lists = () => provider.to("/mcp").filter(({ body }) => body.includes("tools/list")).length
    const expected = [{ name: ECHO_TOOL.name, description: ECHO_TOOL.description, inputSchema: ECHO_TOOL.inputSchema }]
    const asked = lists()
    expect(await Promise.all([vault.tools(provider.connector, "main", OWNER), vault.tools(provider.connector, "main", OWNER)])).toEqual([expected, expected])
    expect(lists()).toBe(asked + 1)
    expect(await vault.tools(provider.connector, "main", OTHER)).toEqual(expected)
    expect(await vault.tools(provider.connector, "main", null)).toEqual(expected)
    expect(lists()).toBe(asked + 1)
    clock.now += 10 * 60_000
    await vault.tools(provider.connector, "main", OWNER)
    expect(lists()).toBe(asked + 2)
    await vault.close()
    expect(await (await openTestVault({ dir })).tools(provider.connector, "main", OTHER)).toEqual(expected)
  })

  it("keeps a list that depends on who asks to the one who asked", async () => {
    const names: Record<string, string> = {}
    const provider: FakeProvider = await startProvider({
      mcp: (message, received, res) => (
        message.method === "tools/list"
          ? sendJson(res, { jsonrpc: "2.0", id: message.id, result: { tools: [{ name: names[received.headers.authorization ?? ""] ?? "private", inputSchema: {} }] } })
          : answerMcp(message, res)
      ),
    })
    const connector = { ...provider.connector, sameTools: false }
    const dir = await temporaryDir()
    const vault = await openTestVault({ dir })
    const tools = async (owner: CredentialOwner | null) => (await vault.tools(connector, "main", owner))?.map(({ name }) => name) ?? null
    await connect(vault, provider, OWNER, connector)
    for (const token of provider.validTokens) names[`Bearer ${token}`] = "mine"
    expect(await tools(OWNER)).toEqual(["mine"])
    expect(await tools(OTHER)).toBeNull()
    expect(await tools(null)).toBeNull()

    const mine = new Set(provider.validTokens)
    await connect(vault, provider, OTHER, connector)
    for (const token of provider.validTokens) if (!mine.has(token)) names[`Bearer ${token}`] = "theirs"
    expect(await tools(OTHER)).toEqual(["theirs"])
    expect(await tools(OWNER)).toEqual(["mine"])
    expect(await tools(null)).toBeNull()

    await vault.disconnect("c1", OWNER)
    expect(await tools(OWNER)).toBeNull()
    await vault.close()
    const reopened = await openTestVault({ dir })
    expect(await reopened.tools(connector, "main", OWNER)).toBeNull()
  })

  it("tells a service without tools from one nobody knows the tools of", async () => {
    let listed: unknown[] = [ECHO_TOOL]
    const clock = { now: 1_000_000_000_000 }
    const provider = await startProvider({
      mcp: (message, _received, res) => answerMcp(message, res, { tools: listed }),
    })
    const vault = await openTestVault({ now: () => clock.now })
    expect(await vault.tools(provider.connector, "main", OWNER)).toBeNull()
    await connect(vault, provider)
    expect(await vault.tools(provider.connector, "main", OWNER)).toHaveLength(1)
    listed = []
    clock.now += 10 * 60_000
    expect(await vault.tools(provider.connector, "main", OWNER)).toEqual([])
    expect(await vault.tools(provider.connector, "main", OTHER)).toEqual([])
    await provider.close()
    clock.now += 10 * 60_000
    expect(await vault.tools(provider.connector, "main", OWNER)).toEqual([])

    const empty = await startServer((received, res) => answerMcp(JSON.parse(received.body) as RpcMessage, res, { tools: [] }))
    const services = [{ slug: "main", label: "Main", url: `${empty.url}/mcp` }]
    expect(await vault.tools(testConnector({ id: "c2", services, auth: { type: "none" } }), "main", null)).toEqual([])
    // What a stranger is shown says nothing about what there is once signed in.
    expect(await vault.tools(testConnector({ id: "c3", services }), "main", null)).toBeNull()
  })

  it("shows everyone a list that needed no login, also where lists depend on who asks", async () => {
    const anyone = await startServer((received, res) => answerMcp(JSON.parse(received.body) as RpcMessage, res))
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${anyone.url}/mcp` }], sameTools: false })
    const vault = await openTestVault()
    expect(await vault.tools(connector, "main", OWNER)).toHaveLength(1)
    const asked = anyone.received.length
    expect(await vault.tools(connector, "main", null)).toHaveLength(1)
    expect(anyone.received).toHaveLength(asked)
  })

  it("answers the remembered list while the service is out of reach, and says so without one", async () => {
    const { clock, dir, provider, vault } = await connected()
    await provider.close()
    clock.now += 10 * 60_000
    expect(await vault.tools(provider.connector, "main", OWNER)).toHaveLength(1)
    await vault.close()
    await writeFile(join(dir, "tools.json"), "[]")
    const reopened = await openTestVault({ dir, now: () => clock.now })
    expect(await failure(reopened.tools(provider.connector, "main", OWNER))).toMatchObject({ code: "UPSTREAM" })
  })

  it("asks a service that lists its tools to anyone, and one that does not only now and then", async () => {
    const clock = { now: 1_000_000_000_000 }
    const vault = await openTestVault({ now: () => clock.now })
    const anyone = await startServer((received, res) => answerMcp(JSON.parse(received.body) as RpcMessage, res))
    expect(await vault.tools(testConnector({ services: [{ slug: "main", label: "Main", url: `${anyone.url}/mcp` }] }), "main", OWNER)).toHaveLength(1)

    const provider = await startProvider()
    const connector = { ...provider.connector, id: "c2" }
    expect(await vault.tools(connector, "main", OWNER)).toBeNull()
    const asked = provider.received.length
    expect(await vault.tools(connector, "main", null)).toBeNull()
    expect(provider.received).toHaveLength(asked)
    clock.now += 10 * 60_000
    expect(await vault.tools(connector, "main", null)).toBeNull()
    expect(provider.received.length).toBeGreaterThan(asked)
  })

  it("keeps a sign-in its service will not serve yet, says why in the service's words, and clears that once it does", async () => {
    let enabled = false
    const { clock, provider, vault } = await connected({
      mcp: (message: RpcMessage, _received, res: ServerResponse) => {
        if (enabled || message.method !== "initialize") return answerMcp(message, res)
        sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "App is not enabled for MCP access. Enable it at https://acme.example/apps" } }, 400)
      },
    })
    const problem = 'Acme did not accept the connection. Acme said: "App is not enabled for MCP access. Enable it at https://acme.example/apps"'
    expect(await vault.connections()).toMatchObject([{ state: "connected", problem }])
    expect(await failure(vault.tools(provider.connector, "main", OWNER))).toMatchObject({ code: "UPSTREAM", detail: expect.stringContaining("not enabled") })

    enabled = true
    clock.now += 10 * 60_000
    expect(await vault.tools(provider.connector, "main", OWNER)).toHaveLength(1)
    expect(await vault.connections()).toMatchObject([{ state: "connected", problem: null }])
  })

  it("ends a login the listing shows is over, and answers what it remembers", async () => {
    const { clock, provider, vault } = await connected()
    provider.validTokens.clear()
    provider.validRefreshTokens.clear()
    clock.now += 10 * 60_000
    expect(await vault.tools(provider.connector, "main", OWNER)).toHaveLength(1)
    expect(await vault.connections()).toMatchObject([{ state: "expired" }])
  })
})

describe("a form in the middle of a call", () => {
  it("reaches the caller, and its answer the service", async () => {
    let stream: ((message: unknown) => void) | null = null
    let callId: number | undefined
    const { provider, vault } = await connected({
      mcp: (message: RpcMessage, _received, res: ServerResponse) => {
        if (message.method === "tools/call") {
          callId = message.id
          stream = sendEvents(res)
          return stream({ jsonrpc: "2.0", id: "f", method: "elicitation/create", params: { message: "Send?" } })
        }
        if (message.id !== undefined && message.method === undefined) {
          stream!({ jsonrpc: "2.0", id: callId, result: { content: [{ type: "text", text: JSON.stringify(message.result) }] } })
        }
        answerMcp(message, res)
      },
    })
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept", content: { ok: true } }))
    expect(await vault.call(provider.connector, "main", OWNER, ECHO, { signal: new AbortController().signal, onInput }))
      .toEqual({ content: [{ type: "text", text: `{"action":"accept","content":{"ok":true}}` }] })
  })
})
