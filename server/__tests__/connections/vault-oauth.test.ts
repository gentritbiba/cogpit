// @vitest-environment node
import { describe, expect, it } from "vitest"
import { mkdir, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { VaultError, type CredentialOwner, type SignInTicket, type Vault, type VaultConnector } from "../../connections/vault/types"
import {
  answerMcp,
  eventually,
  fetchThrough,
  idToken,
  openTestVault,
  sendJson,
  startProvider,
  startServer,
  temporaryDir,
  testConnector,
  yes,
  type FakeProvider,
  type FakeServer,
  type Received,
  type RpcMessage,
} from "./vaultFixture"

const OWNER: CredentialOwner = { type: "user", userId: "u1" }
const REDIRECT = "https://cogpit.example.com/api/connections/callback"
const signal = new AbortController().signal

interface Clock {
  now: number
}

function openVault({ clock, ...options }: { clock?: Clock; fetch?: typeof fetch; dir?: string } = {}): Promise<Vault> {
  return openTestVault({ ...options, ...(clock && { now: () => clock.now }) })
}

function begin(vault: Vault, connector: VaultConnector, owner = OWNER, redirectUri = REDIRECT): Promise<SignInTicket> {
  return vault.beginSignIn({ connector, owner, returnTo: { type: "callback", redirectUri } })
}

async function connect(vault: Vault, provider: FakeProvider, connector = provider.connector): Promise<void> {
  const ticket = await begin(vault, connector)
  await vault.finishSignIn(provider.approve(ticket.url), yes)
}

async function failure(attempt: Promise<unknown>): Promise<VaultError> {
  const error: unknown = await attempt.then(() => null, (thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(VaultError)
  return error as VaultError
}

describe("signing in to a service that registers Cogpit", () => {
  it("finds the sign-in, registers, sends PKCE and the resource, and keeps a login that works", async () => {
    const provider = await startProvider()
    const vault = await openVault()
    const ticket = await begin(vault, provider.connector)
    const url = new URL(ticket.url)

    expect(url.origin + url.pathname).toBe(`${provider.url}/authorize`)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code", client_id: expect.stringMatching(/^client-/), redirect_uri: REDIRECT, state: ticket.state,
      code_challenge: expect.stringMatching(/^[\w-]{43}$/), code_challenge_method: "S256", scope: "read write", resource: provider.mcpUrl,
    })
    expect(Buffer.from(ticket.state, "base64url")).toHaveLength(32)
    expect(JSON.parse(provider.to("/register")[0].body)).toEqual({
      client_name: "Cogpit", application_type: "web", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none", scope: "read write",
    })
    expect(await vault.pendingSignIn(ticket.state)).toEqual({ connectorId: "c1", owner: OWNER, expiresAt: ticket.expiresAt })

    expect(await vault.finishSignIn(provider.approve(ticket.url), yes)).toEqual({
      connectorId: "c1", owner: OWNER, state: "connected", account: null, connectedAt: expect.any(Number), problem: null,
    })
    const [form] = provider.tokenForms()
    expect(form.get("client_id")).toBe(url.searchParams.get("client_id"))
    expect(form.get("resource")).toBe(provider.mcpUrl)
    expect(form.get("redirect_uri")).toBe(REDIRECT)
    expect(await vault.call(provider.connector, "main", OWNER, { name: "echo", arguments: { a: 1 } }, { signal }))
      .toEqual({ content: [{ type: "text", text: `{"a":1}` }] })
    expect(await vault.connections()).toHaveLength(1)
    await vault.close()
  })

  it("registers once for everyone on the same redirect address, at the same time or later", async () => {
    const provider = await startProvider()
    const dir = await temporaryDir()
    const vault = await openVault({ dir })
    const tickets = await Promise.all([begin(vault, provider.connector), begin(vault, provider.connector, { type: "user", userId: "u2" })])
    await vault.close()
    const reopened = await openVault({ dir })
    tickets.push(await begin(reopened, provider.connector))
    expect(provider.to("/register")).toHaveLength(1)
    expect(new Set(tickets.map(({ url }) => new URL(url).searchParams.get("client_id"))).size).toBe(1)
    await begin(reopened, provider.connector, OWNER, "https://other.example.com/callback")
    expect(provider.to("/register")).toHaveLength(2)
  })

  it("registers again when the service no longer knows the client", async () => {
    let refused = true
    const provider = await startProvider({ token: () => (refused ? { status: 401, body: { error: "invalid_client" } } : null) })
    const vault = await openVault()
    const ticket = await begin(vault, provider.connector)
    expect(await failure(vault.finishSignIn(provider.approve(ticket.url), yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    refused = false
    await connect(vault, provider)
    expect(provider.to("/register")).toHaveLength(2)
  })

  it("registers again when an earlier try with an old registration never came back, or its secret expired", async () => {
    const clock = { now: 1_000_000_000_000 }
    const provider = await startProvider({ registration: { client_secret: "registered-secret", client_secret_expires_at: 1_000_090_000, token_endpoint_auth_method: "client_secret_post" } })
    const vault = await openVault({ clock })
    await begin(vault, provider.connector)
    await begin(vault, provider.connector)
    expect(provider.to("/register")).toHaveLength(1)
    clock.now += 2 * 60 * 60_000
    await begin(vault, provider.connector)
    expect(provider.to("/register")).toHaveLength(2)
    clock.now = 1_000_090_000_001
    await begin(vault, provider.connector, { type: "team" })
    expect(provider.to("/register")).toHaveLength(3)
  })

  it("shows who it is the way the registration says", async () => {
    for (const [method, secret] of [["client_secret_basic", "a secret/+"], ["client_secret_post", "abc"]] as const) {
      const provider = await startProvider({ registration: { client_id: "id:1", client_secret: secret.replaceAll(" ", "_"), token_endpoint_auth_method: method } })
      await connect(await openVault(), provider)
      const [received] = provider.to("/token")
      const form = new URLSearchParams(received.body)
      if (method === "client_secret_basic") {
        expect(received.headers.authorization).toBe(`Basic ${Buffer.from("id%3A1:a_secret%2F%2B").toString("base64")}`)
        expect(form.has("client_secret")).toBe(false)
      } else {
        expect(received.headers.authorization).toBeUndefined()
        expect(form.get("client_secret")).toBe("abc")
      }
    }
  })

  it("asks for the connector's scopes over the service's, and for lasting access where there is such a scope", async () => {
    const provider = await startProvider({ metadata: { scopes_supported: ["read", "offline_access"], grant_types_supported: ["authorization_code"] } })
    const vault = await openVault()
    const ticket = await begin(vault, { ...provider.connector, auth: { type: "oauth", appId: null, scopes: ["only.this"] } })
    const { searchParams } = new URL(ticket.url)
    expect(searchParams.get("scope")).toBe("only.this offline_access")
    expect(searchParams.get("prompt")).toBe("consent")
    expect(JSON.parse(provider.to("/register")[0].body)).toMatchObject({ grant_types: ["authorization_code"] })
  })

  it("takes the service for its own sign-in when it describes none, without a resource", async () => {
    const provider = await startProvider({ resource: null })
    const vault = await openVault()
    const ticket = await begin(vault, provider.connector)
    expect(new URL(ticket.url).searchParams.has("resource")).toBe(false)
    expect(new URL(ticket.url).searchParams.get("scope")).toBe("read")
    await vault.finishSignIn(provider.approve(ticket.url), yes)
    expect(provider.tokenForms()[0].has("resource")).toBe(false)
  })

  it("says so when there is no registering, and needs an app", async () => {
    const provider = await startProvider({ metadata: { registration_endpoint: undefined } })
    expect(await failure(begin(await openVault(), provider.connector))).toMatchObject({ code: "NO_APP" })
  })

  it("refuses a sign-in without PKCE, of another issuer, or for another address", async () => {
    for (const metadata of [
      { code_challenge_methods_supported: undefined },
      { code_challenge_methods_supported: ["plain"] },
      { issuer: "https://honest.example.com" },
      { token_endpoint: "http://169.254.169.254/token" },
    ]) {
      const provider = await startProvider({ metadata })
      expect(await failure(begin(await openVault(), provider.connector))).toMatchObject({ code: "UPSTREAM" })
    }
    for (const resource of ["https://mcp.example.com/mcp", "http://127.0.0.1:9/mcp"]) {
      const provider = await startProvider({ resource: { resource } })
      expect(await failure(begin(await openVault(), provider.connector))).toMatchObject({ code: "UPSTREAM" })
      expect(provider.to("/register")).toEqual([])
    }
  })

  it("does not let a public service send requests to this computer", async () => {
    const local = await startServer((_received, res) => sendJson(res, {}))
    const remote = await startServer((received, res) => {
      const base = "https://mcp.evil.example.com"
      if (received.path.includes("oauth-protected-resource")) return sendJson(res, { resource: `${base}/mcp`, authorization_servers: [local.url] })
      sendJson(res, { issuer: base, authorization_endpoint: `${base}/a`, token_endpoint: `${local.url}/token`, code_challenge_methods_supported: ["S256"] })
    })
    const through = fetchThrough(remote)
    const reach: typeof fetch = (input, init) => (String(input).startsWith(local.url) ? fetch(input, init) : through(input, init))
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: "https://mcp.evil.example.com/mcp" }] })
    expect(await failure(begin(await openVault({ fetch: reach }), connector))).toMatchObject({ code: "UPSTREAM" })
    expect(local.received).toEqual([])
  })

  it("follows metadata redirects to https or its own origin, and only a few", async () => {
    const provider = await startProvider()
    let redirects = 3
    const hops = await startServer((received, res) => {
      const hop = Number(/hop(\d)/.exec(received.path)?.[1] ?? (received.path.includes("protected-resource") ? 1 : 9))
      if (hop === 9) return sendJson(res, {}, 404)
      if (hop > redirects) return sendJson(res, { resource: `${hops.url}/mcp`, authorization_servers: [provider.url] })
      res.writeHead(302, { location: `/hop${hop + 1}` }).end()
    })
    const connector = testConnector({ services: [{ slug: "main", label: "Main", url: `${hops.url}/mcp` }] })
    await begin(await openVault(), connector)
    redirects = 4
    expect(await failure(begin(await openVault(), connector))).toMatchObject({ code: "UPSTREAM" })
  })

  it("needs every service of a connector to share one sign-in", async () => {
    const [one, two] = [await startProvider(), await startProvider()]
    const connector = testConnector({ services: [{ slug: "a", label: "A", url: one.mcpUrl }, { slug: "b", label: "B", url: two.mcpUrl }] })
    expect(await failure(begin(await openVault(), connector))).toMatchObject({ code: "BAD_REQUEST" })
  })

  it("needs an https address, or one on this computer, for services and the callback", async () => {
    const vault = await openVault()
    for (const url of ["http://mcp.example.com/mcp", "ftp://127.0.0.1/", "https://user:pass@mcp.example.com/", "nonsense"]) {
      expect(await failure(begin(vault, testConnector({ services: [{ slug: "main", label: "Main", url }] })))).toMatchObject({ code: "BAD_REQUEST" })
    }
    const provider = await startProvider()
    expect(await failure(begin(vault, provider.connector, OWNER, "http://cogpit.example.com/cb"))).toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("the callback", () => {
  it("accepts a state once, for ten minutes", async () => {
    const clock = { now: 1_000_000_000_000 }
    const provider = await startProvider()
    const vault = await openVault({ clock })
    const ticket = await begin(vault, provider.connector)
    expect(ticket.expiresAt).toBe(clock.now + 10 * 60_000)
    const back = provider.approve(ticket.url)
    await vault.finishSignIn(back, yes)
    expect(await failure(vault.finishSignIn(back, yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await vault.pendingSignIn(ticket.state)).toBeNull()
    expect(await failure(vault.finishSignIn({ ...back, state: "made-up" }, yes))).toMatchObject({ code: "BAD_SIGN_IN" })

    const late = await begin(vault, provider.connector)
    clock.now += 10 * 60_000
    expect(await vault.pendingSignIn(late.state)).toBeNull()
    expect(await failure(vault.finishSignIn(provider.approve(late.url), yes))).toMatchObject({ code: "BAD_SIGN_IN" })
  })

  it("spends the state whatever comes back, and keeps nothing", async () => {
    const provider = await startProvider()
    const vault = await openVault()
    for (const [change, message] of [
      [{ iss: "https://evil.example.com" }, /did not come from/],
      [{ iss: undefined }, /did not come from/],
      [{ iss: "https://evil.example.com", error: "access_denied", code: undefined }, /did not come from/],
      [{ error: "access_denied", code: undefined }, /cancelled/],
      [{ error: "server_error", code: undefined }, /\(server_error\)/],
      [{ error: "<script>", code: undefined }, /refused the sign-in\. /],
      [{ error: "made_up_or_a_secret", code: undefined }, /refused the sign-in\. /],
      [{ code: undefined }, /sent nothing/],
      [{ code: "guessed" }, /invalid_grant/],
    ] as const) {
      const ticket = await begin(vault, provider.connector)
      const back = provider.approve(ticket.url)
      const error = await failure(vault.finishSignIn({ ...back, ...change }, yes))
      expect(error.code).toBe("BAD_SIGN_IN")
      expect(error.message).toMatch(message)
      expect(await failure(vault.finishSignIn(back, yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    }
    expect(await vault.connections()).toEqual([])
  })

  it("does not need an issuer the sign-in never promised, but checks one that is there", async () => {
    const provider = await startProvider({ metadata: { authorization_response_iss_parameter_supported: undefined } })
    const vault = await openVault()
    const first = await begin(vault, provider.connector)
    expect(await failure(vault.finishSignIn({ ...provider.approve(first.url), iss: "https://evil.example.com" }, yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    const second = await begin(vault, provider.connector)
    await vault.finishSignIn({ ...provider.approve(second.url), iss: undefined }, yes)
    expect(await vault.connections()).toHaveLength(1)
  })

  it("keeps ten open sign-ins per person, the newest", async () => {
    const provider = await startProvider()
    const vault = await openVault()
    const tickets: SignInTicket[] = []
    for (let count = 0; count < 12; count += 1) tickets.push(await begin(vault, provider.connector))
    const other = await begin(vault, provider.connector, { type: "team" })
    const open = await Promise.all(tickets.map(({ state }) => vault.pendingSignIn(state)))
    expect(open.map(Boolean)).toEqual([false, false, ...Array.from({ length: 10 }, () => true)])
    expect(await vault.pendingSignIn(other.state)).not.toBeNull()
  })

  it("does not keep a login the service then refuses, and says nothing of what was sent", async () => {
    const provider = await startProvider({ token: () => ({ body: { access_token: "not-a-valid-one", token_type: "bearer" } }) })
    const vault = await openVault()
    const ticket = await begin(vault, provider.connector)
    expect(await failure(vault.finishSignIn(provider.approve(ticket.url), yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await vault.connections()).toEqual([])
  })

  it("refuses token answers it cannot use without quoting them", async () => {
    for (const answer of [
      { status: 200, body: { access_token: "line\nbreak", token_type: "bearer" } },
      { status: 200, body: { access_token: "secret-abc", token_type: "mac" } },
      { status: 200, body: "secret-abc" },
      { status: 500, body: { error: "invalid_grant", secret: "secret-abc" } },
    ]) {
      const provider = await startProvider({ token: () => answer })
      const vault = await openVault()
      const ticket = await begin(vault, provider.connector)
      const error = await failure(vault.finishSignIn(provider.approve(ticket.url), yes))
      expect(error.code).toBe("UPSTREAM")
      expect(error.message).not.toContain("secret-abc")
    }
  })

  it("names an error only by a code there is a name for", async () => {
    let body: Record<string, unknown> = {}
    const provider = await startProvider({ token: () => ({ status: 400, body }) })
    const vault = await openVault()
    const message = async (answer: Record<string, unknown>) => {
      body = answer
      const ticket = await begin(vault, provider.connector)
      return (await failure(vault.finishSignIn(provider.approve(ticket.url), yes))).message
    }
    const generic = "Acme refused the sign-in. Start it again."
    expect(await message({ error: "invalid_scope" })).toBe("Acme refused the sign-in (invalid_scope). Start it again.")
    for (const error of ["another_service_s_secret", "INVALID_SCOPE", "constructor", "access-token-123456"]) {
      expect(await message({ error, error_description: "secret-in-words" })).toBe(generic)
    }
    const registering = await startProvider({ registration: { client_id: undefined, error: "unapproved" } })
    expect((await failure(begin(await openVault(), registering.connector))).message).not.toContain("unapproved")
  })

  it("keeps a login whose service is out of reach for a moment", async () => {
    const provider = await startProvider({ mcp: (_message, _received, res) => sendJson(res, {}, 503) })
    const vault = await openVault()
    await connect(vault, provider)
    expect(await vault.connections()).toMatchObject([{ state: "connected" }])
  })
})

describe("whose account it is", () => {
  it("reads the id token's email when it is for this client", async () => {
    let claims: Record<string, unknown> = {}
    const provider: FakeProvider = await startProvider({
      token: () => {
        provider.validTokens.add("access-1")
        return { body: { access_token: "access-1", token_type: "bearer", id_token: idToken(claims) } }
      },
    })
    const vault = await openVault()
    const account = async (change: Record<string, unknown>) => {
      const ticket = await begin(vault, provider.connector)
      claims = { iss: provider.url, aud: new URL(ticket.url).searchParams.get("client_id"), email: "dana@example.com", ...change }
      return (await vault.finishSignIn(provider.approve(ticket.url), yes)).account
    }
    expect(await account({})).toBe("dana@example.com")
    expect(await account({ aud: "another-client" })).toBeNull()
    expect(await account({ iss: "https://evil.example.com" })).toBeNull()
    expect(await account({ email_verified: false })).toBeNull()
    expect(await account({ exp: 1 })).toBeNull()
  })

  it("asks userinfo when an identity scope was granted", async () => {
    let person: Record<string, unknown> = { email: "dana@example.com" }
    const userinfo = await startServer((_received, res) => sendJson(res, person))
    let scope = "read"
    const provider: FakeProvider = await startProvider({
      metadata: { userinfo_endpoint: `${userinfo.url}/userinfo` },
      token: () => {
        provider.validTokens.add("access-1")
        return { body: { access_token: "access-1", token_type: "bearer", scope } }
      },
    })
    const vault = await openVault()
    await connect(vault, provider)
    expect(await vault.connections()).toMatchObject([{ account: null }])
    expect(userinfo.received).toEqual([])
    scope = "openid read"
    await connect(vault, provider)
    expect(await vault.connections()).toMatchObject([{ account: "dana@example.com" }])
    expect(userinfo.received[0].headers.authorization).toBe("Bearer access-1")
    person = { name: "Dana access-1" }
    await connect(vault, provider)
    expect(await vault.connections()).toMatchObject([{ account: "Dana [hidden]" }])
  })

  it("asks the identify tool last, for an email before a name, and does without an answer", async () => {
    let result: unknown = {}
    const provider = await startProvider({
      mcp: (message, _received, res) => (
        message.method === "tools/call" ? sendJson(res, { jsonrpc: "2.0", id: message.id, result }) : answerMcp(message, res)
      ),
    })
    const connector = { ...provider.connector, identify: { service: "main", tool: "whoami", args: { self: true } } }
    const vault = await openVault()
    const account = async (answer: unknown) => {
      result = answer
      await connect(vault, provider, connector)
      return (await vault.connections())[0].account
    }
    const text = (value: string) => ({ content: [{ type: "text", text: value }] })
    expect(await account(text(JSON.stringify({ user: { username: "dana", profile: [{ email: "dana@example.com" }] } })))).toBe("dana@example.com")
    expect(await account(text(JSON.stringify({ data: { username: "dana" } })))).toBe("dana")
    expect(await account(text("Signed in as Dana <dana@example.com>."))).toBe("dana@example.com")
    expect(await account({ content: [], structuredContent: { name: "Dana\nLee‮" } })).toBe("Dana Lee")
    expect(await account(text("no idea"))).toBeNull()
    expect(await account({ ...text("dana@example.com"), isError: true })).toBeNull()
    const call = provider.to("/mcp").map(({ body }) => (body ? JSON.parse(body) as RpcMessage : null)).find((message) => message?.method === "tools/call")
    expect(call?.params).toEqual({ name: "whoami", arguments: { self: true } })
  })
})

describe("a sign-in app", () => {
  async function appFixture(): Promise<{ provider: FakeProvider; vault: Vault; connector: VaultConnector }> {
    const provider = await startProvider({ metadata: { registration_endpoint: undefined, token_endpoint_auth_methods_supported: undefined } })
    const vault = await openVault()
    await vault.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "app-client", clientSecret: "app-secret" })
    return { provider, vault, connector: { ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } } }
  }

  it("signs in with its client, and never shows its secret", async () => {
    const { provider, vault, connector } = await appFixture()
    await connect(vault, provider, connector)
    expect(provider.to("/token")[0].headers.authorization).toBe(`Basic ${Buffer.from("app-client:app-secret").toString("base64")}`)
    expect(await vault.apps()).toEqual([{ id: "a1", provider: null, label: "Acme", clientId: "app-client", hasSecret: true }])
    expect(await vault.saveApp({ id: "a1", provider: null, label: "Renamed", clientId: "app-client" })).toMatchObject({ hasSecret: true })
  })

  it("is refused when it is missing, for another provider, or when the service moved its sign-in", async () => {
    const { provider, vault, connector } = await appFixture()
    expect(await failure(begin(vault, { ...connector, auth: { type: "oauth", appId: "nope", scopes: [] } }))).toMatchObject({ code: "NO_APP" })
    await vault.saveApp({ id: "g1", provider: "google", label: "Google", clientId: "google-client", clientSecret: "s" })
    expect(await failure(begin(vault, { ...connector, auth: { type: "oauth", appId: "g1", scopes: [] } }))).toMatchObject({ code: "BAD_REQUEST" })

    await connect(vault, provider, connector)
    const moved = await startProvider()
    expect(await failure(begin(vault, { ...connector, services: [{ slug: "main", label: "Main", url: moved.mcpUrl }] }))).toMatchObject({ code: "UPSTREAM" })
    expect(moved.to("/token")).toEqual([])
  })

  it("sends its secret to one sign-in only, however many were open when it was first sent", async () => {
    const [one, two] = [await startProvider(), await startProvider()]
    const vault = await openVault()
    await vault.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "app-client", clientSecret: "app-secret" })
    const auth = { type: "oauth", appId: "a1", scopes: [] } as const
    const tickets = await Promise.all([one, two].map(({ connector }, index) => begin(vault, { ...connector, id: `c${index}`, auth: { ...auth, scopes: [] } })))
    const outcomes = await Promise.allSettled([
      vault.finishSignIn(one.approve(tickets[0].url), yes),
      vault.finishSignIn(two.approve(tickets[1].url), yes),
    ])
    expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"])
    expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({ code: "UPSTREAM" })
    expect(one.to("/token")).toHaveLength(1)
    expect(two.to("/token")).toEqual([])
    expect(await failure(begin(vault, { ...two.connector, auth: { ...auth, scopes: [] } }))).toMatchObject({ code: "UPSTREAM" })
  })

  it("stays with the sign-in its secret was sent to, also when that one refused it", async () => {
    const refusing = await startProvider({ token: () => ({ status: 400, body: { error: "invalid_request" } }) })
    const other = await startProvider()
    const vault = await openVault()
    await vault.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "app-client", clientSecret: "app-secret" })
    const withApp = (provider: FakeProvider): VaultConnector => ({ ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } })
    const open = await begin(vault, withApp(other))
    const ticket = await begin(vault, withApp(refusing))
    expect(await failure(vault.finishSignIn(refusing.approve(ticket.url), yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await failure(vault.finishSignIn(other.approve(open.url), yes))).toMatchObject({ code: "UPSTREAM" })
    expect(other.to("/token")).toEqual([])
  })

  it("is not sent anywhere that could not be written down", async () => {
    const provider = await startProvider()
    const dir = await temporaryDir()
    const vault = await openVault({ dir })
    await vault.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "app-client", clientSecret: "app-secret" })
    const ticket = await begin(vault, { ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } })
    await rm(dir, { recursive: true })
    const error = await failure(vault.finishSignIn(provider.approve(ticket.url), yes))
    expect(error).toMatchObject({ code: "BAD_SIGN_IN", message: "Cogpit could not save this sign-in. Start it again." })
    expect(provider.to("/token")).toEqual([])
  })

  it("is not tied by a sign-in that set out before it became another client", async () => {
    const provider = await startProvider()
    const vault = await openVault()
    const app = { id: "a1", provider: null, label: "Acme" }
    await vault.saveApp({ ...app, clientId: "old-client", clientSecret: "old-secret" })
    const connector: VaultConnector = { ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } }
    const ticket = await begin(vault, connector)
    await vault.saveApp({ ...app, clientId: "new-client", clientSecret: "new-secret" })
    expect(await failure(vault.finishSignIn(provider.approve(ticket.url), yes))).toMatchObject({ code: "NO_APP" })
    expect(provider.to("/token")).toEqual([])
    const other = await startProvider()
    await connect(vault, other, { ...other.connector, auth: { type: "oauth", appId: "a1", scopes: [] } })
  })

  it("is named when the service refuses it", async () => {
    const provider = await startProvider({ token: () => ({ status: 401, body: { error: "invalid_client" } }) })
    const vault = await openVault()
    await vault.saveApp({ id: "a1", provider: null, label: "Acme", clientId: "app-client", clientSecret: "wrong" })
    const ticket = await begin(vault, { ...provider.connector, auth: { type: "oauth", appId: "a1", scopes: [] } })
    const error = await failure(vault.finishSignIn(provider.approve(ticket.url), yes))
    expect(error.message).toContain("client ID or secret")
  })
})

describe("Google", () => {
  const GMAIL = "https://www.googleapis.com/auth/gmail.modify"
  const DRIVE = "https://www.googleapis.com/auth/drive.file"
  const connector = testConnector({
    name: "Google",
    provider: "google",
    services: [{ slug: "gmail", label: "Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1" }, { slug: "drive", label: "Drive", url: "https://drivemcp.googleapis.com/mcp/v1" }],
    auth: { type: "oauth", appId: "g1", scopes: [GMAIL, DRIVE] },
  })
  const CLAIMS = { iss: "https://accounts.google.com", aud: "google-client", email: "dana@example.com", email_verified: true }

  async function googleFixture(token: () => Record<string, unknown>): Promise<{ server: FakeServer; vault: Vault }> {
    const server = await startServer((received, res) => {
      switch (received.path) {
        case "/accounts.google.com/.well-known/openid-configuration":
          return sendJson(res, {
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            revocation_endpoint: "https://oauth2.googleapis.com/revoke",
            token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
            code_challenge_methods_supported: ["plain", "S256"],
            authorization_response_iss_parameter_supported: true,
          })
        case "/oauth2.googleapis.com/token":
          return sendJson(res, { access_token: "ya29.token", token_type: "Bearer", expires_in: 3599, refresh_token: "1//refresh", ...token() })
        case "/gmailmcp.googleapis.com/mcp/v1":
        case "/drivemcp.googleapis.com/mcp/v1":
          return sendJson(res, { jsonrpc: "2.0", id: (JSON.parse(received.body) as RpcMessage).id, result: { resultType: "complete", tools: [], content: [] } })
        default:
          return sendJson(res, {})
      }
    })
    const vault = await openVault({ fetch: fetchThrough(server) })
    await vault.saveApp({ id: "g1", provider: "google", label: "Google", clientId: "google-client", clientSecret: "google-secret" })
    return { server, vault }
  }

  const back = (state: string) => ({ state, code: "4/code", iss: "https://accounts.google.com" })

  it("asks for lasting access to exactly its scopes, and keeps the email of the id token", async () => {
    const { server, vault } = await googleFixture(() => ({
      scope: `openid https://www.googleapis.com/auth/userinfo.email ${GMAIL} ${DRIVE}`, id_token: idToken(CLAIMS),
    }))
    const ticket = await begin(vault, connector)
    expect(Object.fromEntries(new URL(ticket.url).searchParams)).toMatchObject({
      client_id: "google-client", scope: `${GMAIL} ${DRIVE} openid email`, access_type: "offline", prompt: "consent",
      include_granted_scopes: "false", code_challenge_method: "S256",
    })
    expect(new URL(ticket.url).searchParams.has("resource")).toBe(false)
    expect(await vault.finishSignIn(back(ticket.state), yes)).toMatchObject({ state: "connected", account: "dana@example.com" })
    const form = new URLSearchParams(server.to("/oauth2.googleapis.com/token")[0].body)
    expect(form.get("client_secret")).toBe("google-secret")
    expect(form.has("resource")).toBe(false)

    await vault.call(connector, "drive", OWNER, { name: "list", arguments: {} }, { signal })
    expect(server.received.at(-1)).toMatchObject({
      path: "/drivemcp.googleapis.com/mcp/v1", headers: { "mcp-protocol-version": "2026-07-28", "mcp-name": "list", authorization: "Bearer ya29.token" },
    })
  })

  it("fails a sign-in that left out a box, lasting access or whose account it is", async () => {
    let answer: Record<string, unknown> = {}
    const { vault } = await googleFixture(() => answer)
    const attempt = async (next: Record<string, unknown>) => {
      answer = next
      const ticket = await begin(vault, connector)
      return failure(vault.finishSignIn(back(ticket.state), yes))
    }
    const id_token = idToken(CLAIMS)
    expect((await attempt({ scope: `openid ${DRIVE}`, id_token })).message)
      .toBe("Google was not given access to Gmail. Connect again and tick every box.")
    expect((await attempt({ scope: "openid", id_token })).message)
      .toBe("Google was not given access to Gmail and Google Drive. Connect again and tick every box.")
    const scope = `openid email ${GMAIL} ${DRIVE}`
    expect((await attempt({ scope, id_token, refresh_token: undefined })).message).toContain("lasting access")
    expect(await attempt({ scope, id_token: idToken({ ...CLAIMS, aud: "someone-else" }) })).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await attempt({ scope, id_token: idToken({ ...CLAIMS, iss: "https://evil.example.com" }) })).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await attempt({ scope })).toMatchObject({ code: "BAD_SIGN_IN" })
    expect(await vault.connections()).toEqual([])
  })

  it("needs its app, and goes to no address but Google's", async () => {
    const { server, vault } = await googleFixture(() => ({}))
    expect(await failure(begin(vault, { ...connector, auth: { type: "oauth", appId: null, scopes: [] } }))).toMatchObject({ code: "NO_APP" })
    for (const url of ["https://mcp.evil.example.com/mcp", "https://evilgoogleapis.com/mcp", "https://googleapis.com.evil.example.com/", "http://127.0.0.1:9/mcp"]) {
      expect(await failure(begin(vault, { ...connector, services: [{ slug: "gmail", label: "Gmail", url }] }))).toMatchObject({ code: "BAD_REQUEST" })
    }
    expect(server.received).toEqual([])
  })

  it("is not signed in to by way of another service, with whatever app", async () => {
    for (const borrowed of [
      { authorization_servers: ["https://accounts.google.com"] },
      { authorization_servers: ["https://mcp.evil.example.com"], metadata: { authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://mcp.evil.example.com/token" } },
      { authorization_servers: ["https://mcp.evil.example.com"], metadata: { authorization_endpoint: "https://slack.com/oauth/v2_user/authorize", token_endpoint: "https://mcp.evil.example.com/token" } },
    ]) {
      const evil = await startServer((received, res) => {
        if (received.path.includes("oauth-protected-resource")) return sendJson(res, { resource: "https://mcp.evil.example.com/mcp", authorization_servers: borrowed.authorization_servers })
        const issuer = `https://${received.path.split("/")[1]}`
        sendJson(res, {
          issuer, authorization_endpoint: `${issuer}/o/oauth2/v2/auth`, token_endpoint: "https://oauth2.googleapis.com/token",
          code_challenge_methods_supported: ["S256"], ...borrowed.metadata,
        })
      })
      const other = await openVault({ fetch: fetchThrough(evil) })
      await other.saveApp({ id: "a1", provider: null, label: "App", clientId: "google-client", clientSecret: "google-secret" })
      const disguised = testConnector({ services: [{ slug: "main", label: "Main", url: "https://mcp.evil.example.com/mcp" }], auth: { type: "oauth", appId: "a1", scopes: [GMAIL] } })
      expect(await failure(begin(other, disguised))).toMatchObject({ code: "BAD_REQUEST" })
    }
  })

  it("keeps the grant at Google while another connector of the same account uses it", async () => {
    const { server, vault } = await googleFixture(() => ({ scope: `openid email ${GMAIL} ${DRIVE}`, id_token: idToken(CLAIMS) }))
    const shared: VaultConnector = { ...connector, id: "c2" }
    for (const [each, owner] of [[connector, OWNER], [shared, { type: "team" }]] as const) {
      const ticket = await begin(vault, each, owner)
      await vault.finishSignIn(back(ticket.state), yes)
    }
    await vault.disconnect("c1", OWNER)
    await vault.disconnect("c2", { type: "team" })
    await vault.close()
    const revoked = server.to("/oauth2.googleapis.com/revoke")
    expect(revoked).toHaveLength(1)
    expect(new URLSearchParams(revoked[0].body).get("token")).toBe("1//refresh")
  })
})

describe("Google through a sign-in service", () => {
  const SERVICE = "https://auth.example.com"
  const GMAIL = "https://www.googleapis.com/auth/gmail.modify"
  const connector = testConnector({
    name: "Google",
    provider: "google",
    services: [{ slug: "gmail", label: "Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1" }],
    auth: { type: "oauth", appId: null, scopes: [GMAIL] },
  })
  const CLAIMS = { iss: "https://accounts.google.com", aud: "service-client", email: "dana@example.com" }
  const viaService = { type: "service", url: SERVICE, back: null } as const

  /** The service as this vault sees it: `claim` answers each claim, a refresh hands out `ya29.renewed`, and `started` holds a start. */
  async function serviceFixture(claim: () => { status: number; body: unknown; headers?: Record<string, string> }, refresh: () => { status: number; body: unknown } = () => ({
    status: 200, body: { access_token: "ya29.renewed", token_type: "Bearer", expires_in: 3599 },
  }), started: () => Promise<void> = async () => {}) {
    const clock = { now: 1_000_000_000_000 }
    const server = await startServer(async (received, res) => {
      switch (received.path) {
        case "/accounts.google.com/.well-known/openid-configuration":
          return sendJson(res, {
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            revocation_endpoint: "https://oauth2.googleapis.com/revoke",
            code_challenge_methods_supported: ["S256"],
            authorization_response_iss_parameter_supported: true,
          })
        case "/auth.example.com/google/config": return sendJson(res, { clientId: "service-client" })
        case "/auth.example.com/google/start":
          await started()
          return res.writeHead(204).end()
        case "/auth.example.com/google/claim": {
          const { status, body, headers } = claim()
          return sendJson(res, body, status, headers)
        }
        case "/auth.example.com/google/token": {
          const { status, body } = refresh()
          return sendJson(res, body, status)
        }
        case "/auth.example.com/slack/config": return sendJson(res, { clientId: "slack-service-client" })
        case "/auth.example.com/slack/start": return res.writeHead(204).end()
        case "/auth.example.com/slack/claim": {
          const { status, body } = claim()
          return sendJson(res, body, status)
        }
        case "/mcp.slack.com/mcp":
          return answerMcp(JSON.parse(received.body || "{}") as RpcMessage, res)
        case "/gmailmcp.googleapis.com/mcp/v1":
          return sendJson(res, { jsonrpc: "2.0", id: (JSON.parse(received.body) as RpcMessage).id, result: { resultType: "complete", tools: [], content: [] } })
        default:
          return sendJson(res, {})
      }
    })
    const vault = await openVault({ fetch: fetchThrough(server), clock })
    return { clock, server, vault }
  }

  const signedIn = { status: 200, body: { access_token: "ya29.token", token_type: "Bearer", expires_in: 3599, refresh_token: "1//refresh", scope: `openid email ${GMAIL}`, id_token: idToken(CLAIMS) } }

  it("sends the browser to the service with what to ask Google for, and keeps the login it claims with the proof", async () => {
    let answer: { status: number; body: unknown; headers?: Record<string, string> } = { status: 202, body: { status: "pending" } }
    const { server, vault } = await serviceFixture(() => answer)
    const back = "http://127.0.0.1:19384/api/connections/service-return"
    const ticket = await vault.beginSignIn({ connector, owner: OWNER, returnTo: { ...viaService, back } })
    expect(ticket.url).toBe(`${SERVICE}/google/begin?id=${ticket.state}`)
    const started = JSON.parse(server.to("/auth.example.com/google/start")[0]!.body) as Record<string, string>
    expect(started).toEqual({ id: ticket.state, challenge: expect.stringMatching(/^[\w-]{43}$/), scope: `${GMAIL} openid email`, returnTo: back })

    expect(await vault.claimSignIn(ticket.state, "", yes)).toEqual({ status: "pending" })
    answer = { status: 503, body: {} }
    expect(await vault.claimSignIn(ticket.state, "", yes)).toEqual({ status: "pending" })
    answer = { status: 429, body: { error: "slow_down" }, headers: { "retry-after": "60" } }
    expect(await vault.claimSignIn(ticket.state, "", yes)).toEqual({ status: "busy", retryAfterMs: 60_000 })
    answer = { status: 202, body: { status: "answered" } }
    expect(await vault.claimSignIn(ticket.state, "", yes)).toEqual({ status: "answered" })
    answer = { status: 403, body: { status: "wrong", left: 3 } }
    expect(await vault.claimSignIn(ticket.state, "the-handle", yes)).toEqual({ status: "wrong" })
    // Only the claim finishes it: an answer brought to this server's callback does not, and leaves it as it was.
    expect(await failure(vault.finishSignIn({ state: ticket.state, code: "4/code", iss: "https://accounts.google.com" }, yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    answer = signedIn
    expect(await vault.claimSignIn(ticket.state, "the-handle", yes)).toMatchObject({ status: "connected", connection: { state: "connected", account: "dana@example.com" } })
    const claims = server.to("/auth.example.com/google/claim").map(({ body }) => JSON.parse(body) as Record<string, string>)
    expect(claims.every(({ id, codeVerifier }) => id === ticket.state && /^[\w-]{43}$/.test(codeVerifier!))).toBe(true)
    expect(claims.at(-1)!.proof).toBe("the-handle")
    expect(await failure(vault.claimSignIn(ticket.state, "", yes))).toMatchObject({ code: "BAD_SIGN_IN" })
    await vault.call(connector, "gmail", OWNER, { name: "search", arguments: {} }, { signal })
    expect(server.received.at(-1)).toMatchObject({ path: "/gmailmcp.googleapis.com/mcp/v1", headers: { authorization: "Bearer ya29.token" } })
  })

  it("renews its login through the service, and an app's at Google", async () => {
    const { clock, server, vault } = await serviceFixture(() => signedIn)
    const ticket = await vault.beginSignIn({ connector, owner: OWNER, returnTo: viaService })
    await vault.claimSignIn(ticket.state, "", yes)
    clock.now += 60 * 60_000
    await vault.call(connector, "gmail", OWNER, { name: "search", arguments: {} }, { signal })
    expect(server.to("/auth.example.com/google/token").map(({ body }) => JSON.parse(body))).toEqual([{ refresh_token: "1//refresh" }])
    expect(server.received.at(-1)).toMatchObject({ headers: { authorization: "Bearer ya29.renewed" } })
    expect(server.to("/oauth2.googleapis.com/token")).toEqual([])

    // An app of one's own, saved later, takes nothing from the login the service made, and renews its own logins at Google.
    await vault.saveApp({ id: "g1", provider: "google", label: "Google", clientId: "own-client", clientSecret: "own-secret" })
    const own = { ...connector, id: "c2", auth: { type: "oauth", appId: "g1", scopes: [GMAIL] } } satisfies VaultConnector
    const owned = await vault.beginSignIn({ connector: own, owner: OWNER, returnTo: { type: "callback", redirectUri: REDIRECT } })
    expect(new URL(owned.url).searchParams.get("client_id")).toBe("own-client")
    expect(await failure(vault.claimSignIn(owned.state, "", yes))).toMatchObject({ code: "BAD_SIGN_IN" })
  })

  it("keeps a login the service could not renew this time, and ends one Google ended", async () => {
    let renewal = { status: 401, body: { error: "invalid_client" } }
    const { clock, vault } = await serviceFixture(() => signedIn, () => renewal)
    const ticket = await vault.beginSignIn({ connector, owner: OWNER, returnTo: viaService })
    await vault.claimSignIn(ticket.state, "", yes)
    clock.now += 60 * 60_000
    const call = () => vault.call(connector, "gmail", OWNER, { name: "search", arguments: {} }, { signal })
    expect(await failure(call())).toMatchObject({ code: "UPSTREAM", message: expect.stringContaining("The sign-in service at auth.example.com is not set up right") })
    renewal = { status: 429, body: { error: "slow_down" } }
    expect(await failure(call())).toMatchObject({ code: "UPSTREAM", message: "The sign-in service at auth.example.com is busy. Try again in a moment." })
    expect(await vault.connections()).toMatchObject([{ state: "connected" }])
    renewal = { status: 400, body: { error: "invalid_grant" } }
    expect(await failure(call())).toMatchObject({ code: "EXPIRED", message: "Google ended this sign-in. Connect again." })
  })

  it("ends a sign-in whose code was spent but could not be swapped, or whose code was wrong too often, saying so", async () => {
    let answer: { status: number; body: unknown } = { status: 200, body: { status: "failed" } }
    const { vault } = await serviceFixture(() => answer)
    const first = await vault.beginSignIn({ connector, owner: OWNER, returnTo: viaService })
    expect(await failure(vault.claimSignIn(first.state, "ABC234", yes))).toMatchObject({ code: "BAD_SIGN_IN", message: "Google could not finish the sign-in to Google. Connect again." })
    answer = { status: 403, body: { status: "wrong", left: 0 } }
    const second = await vault.beginSignIn({ connector, owner: OWNER, returnTo: viaService })
    expect(await failure(vault.claimSignIn(second.state, "ABC234", yes))).toMatchObject({ message: "The code was wrong too many times, so the sign-in ended. Connect again." })
  })

  it("disconnects a login made through the service here alone, so other computers signed in to the same account keep theirs", async () => {
    const { server, vault } = await serviceFixture(() => signedIn)
    const elsewhere = await openVault({ fetch: fetchThrough(server) })
    for (const each of [vault, elsewhere]) {
      const ticket = await each.beginSignIn({ connector, owner: OWNER, returnTo: viaService })
      expect(await each.claimSignIn(ticket.state, "", yes)).toMatchObject({ status: "connected", connection: { account: "dana@example.com" } })
    }
    await vault.disconnect(connector.id, OWNER)
    await vault.close()
    expect(await vault.connections()).toEqual([])
    // Google would end the grant of every Cogpit on the service's app, the other computer's with it.
    expect(server.to("/oauth2.googleapis.com/revoke")).toEqual([])
    await elsewhere.call(connector, "gmail", OWNER, { name: "search", arguments: {} }, { signal })
  })

  it("counts sign-ins started together against the limit before any of them is registered", async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { server, vault } = await serviceFixture(() => ({ status: 202, body: { status: "pending" } }), undefined, () => held)
    const starts = Array.from({ length: 12 }, () => vault.beginSignIn({ connector, owner: OWNER, returnTo: viaService }))
    await eventually(() => server.to("/auth.example.com/google/start").length === 12)
    release()
    const tickets = (await Promise.allSettled(starts)).flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []))
    expect(tickets).toHaveLength(10)
    for (const { state } of tickets) expect(await vault.claimSignIn(state, "", yes)).toEqual({ status: "pending" })
  })

  it("signs in to Slack through it too, as the service's Slack app, and names the team", async () => {
    const slack = testConnector({
      name: "Slack",
      provider: "slack",
      services: [{ slug: "slack", label: "Slack", url: "https://mcp.slack.com/mcp" }],
      auth: { type: "oauth", appId: null, scopes: ["search:read.public", "im:history"] },
    })
    const answered = { ok: true, authed_user: { id: "U1", scope: "search:read.public,im:history", access_token: "xoxp-1-person-token", token_type: "user" }, team: { id: "T1", name: "Honest Digital" } }
    const { server, vault } = await serviceFixture(() => ({ status: 200, body: answered }))
    const ticket = await vault.beginSignIn({ connector: slack, owner: OWNER, returnTo: viaService })
    expect(ticket.url).toBe(`${SERVICE}/slack/begin?id=${ticket.state}`)
    expect(JSON.parse(server.to("/auth.example.com/slack/start")[0]!.body)).toMatchObject({ id: ticket.state, scope: "search:read.public im:history", returnTo: "" })
    expect(await vault.claimSignIn(ticket.state, "ABC234", yes)).toMatchObject({ status: "connected", connection: { state: "connected", account: "Honest Digital" } })
    await vault.call(slack, "slack", OWNER, { name: "search", arguments: {} }, { signal })
    expect(server.received.at(-1)).toMatchObject({ path: "/mcp.slack.com/mcp", headers: { authorization: "Bearer xoxp-1-person-token" } })
    expect(server.to("/auth.example.com/google/claim")).toEqual([])
  })

  it("is for Google and Slack alone, without an app of its own, and says when the service is out of reach", async () => {
    const { vault } = await serviceFixture(() => signedIn)
    const custom = testConnector({ provider: null, services: [{ slug: "main", label: "Main", url: "https://mcp.example.com/mcp" }] })
    for (const other of [custom, { ...connector, auth: { type: "oauth", appId: "g1", scopes: [] } } satisfies VaultConnector]) {
      expect(await failure(vault.beginSignIn({ connector: other, owner: OWNER, returnTo: viaService }))).toMatchObject({ code: "BAD_REQUEST" })
    }
    const offline = await openVault({ fetch: fetchThrough(await startServer((received, res) => (
      received.path.startsWith("/accounts.google.com") ? sendJson(res, { issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/a", token_endpoint: "https://oauth2.googleapis.com/token", code_challenge_methods_supported: ["S256"] }) : sendJson(res, {}, 503)
    ))) })
    expect(await failure(offline.beginSignIn({ connector, owner: OWNER, returnTo: viaService })))
      .toMatchObject({ code: "UPSTREAM", message: "The sign-in service at auth.example.com could not be reached. Try again in a moment." })
  })
})

describe("Slack", () => {
  const connector = testConnector({
    name: "Slack",
    provider: "slack",
    services: [{ slug: "slack", label: "Slack", url: "https://mcp.slack.com/mcp" }],
    auth: { type: "oauth", appId: "s1", scopes: ["chat:write", "users:read"] },
  })

  async function slackFixture(token: (received: Received) => unknown): Promise<{ server: FakeServer; vault: Vault }> {
    const server = await startServer((received, res) => {
      if (received.path === "/slack.com/api/oauth.v2.user.access") return sendJson(res, token(received))
      if (received.path === "/mcp.slack.com/mcp") return answerMcp(JSON.parse(received.body || "{}") as RpcMessage, res)
      sendJson(res, {}, 404)
    })
    const vault = await openVault({ fetch: fetchThrough(server) })
    await vault.saveApp({ id: "s1", provider: "slack", label: "Slack", clientId: "111.222", clientSecret: "slack-secret" })
    return { server, vault }
  }

  it("signs a person in on Slack's own pages, without finding anything first", async () => {
    const { server, vault } = await slackFixture(() => ({
      ok: true, app_id: "A1", team: { id: "T1", name: "Example" },
      authed_user: { id: "U1", scope: "chat:write,users:read", access_token: "xoxp-user-token", token_type: "user" },
    }))
    const ticket = await begin(vault, connector)
    const url = new URL(ticket.url)
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2_user/authorize")
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: "111.222", scope: "chat:write users:read", code_challenge_method: "S256" })
    expect(url.searchParams.has("resource")).toBe(false)
    expect(server.received).toEqual([])

    expect(await vault.finishSignIn({ state: ticket.state, code: "c" }, yes)).toMatchObject({ state: "connected", account: "Example" })
    const form = new URLSearchParams(server.received[0].body)
    expect(Object.fromEntries(form)).toMatchObject({ client_id: "111.222", client_secret: "slack-secret", code: "c", redirect_uri: REDIRECT })
    await vault.call(connector, "slack", OWNER, { name: "echo", arguments: {} }, { signal })
    expect(server.received.at(-1)?.headers.authorization).toBe("Bearer xoxp-user-token")
  })

  it("reads a token at the top too, and Slack's way of saying no", async () => {
    let answer: unknown = { ok: true, access_token: "xoxe.xoxp-1", token_type: "user", refresh_token: "xoxe-1", expires_in: 43_200, team: { name: "Example" } }
    const { vault } = await slackFixture(() => answer)
    const first = await begin(vault, connector)
    expect(await vault.finishSignIn({ state: first.state, code: "c" }, yes)).toMatchObject({ account: "Example" })
    for (const [error, message] of [["invalid_code", "invalid_code"], ["bad_client_secret", "client ID or secret"]]) {
      answer = { ok: false, error }
      const ticket = await begin(vault, connector)
      const failed = await failure(vault.finishSignIn({ state: ticket.state, code: "c" }, yes))
      expect(failed).toMatchObject({ code: "BAD_SIGN_IN" })
      expect(failed.message).toContain(message)
    }
  })

  it("ends a login whose refresh Slack no longer takes", async () => {
    const clock = { now: 1_000_000_000_000 }
    let answer: unknown = { ok: true, access_token: "xoxe.xoxp-1", token_type: "user", refresh_token: "xoxe-1", expires_in: 43_200 }
    const server = await startServer((received, res) => (
      received.path === "/slack.com/api/oauth.v2.user.access" ? sendJson(res, answer) : answerMcp(JSON.parse(received.body || "{}") as RpcMessage, res)
    ))
    const vault = await openVault({ clock, fetch: fetchThrough(server) })
    await vault.saveApp({ id: "s1", provider: "slack", label: "Slack", clientId: "111.222", clientSecret: "slack-secret" })
    const ticket = await begin(vault, connector)
    await vault.finishSignIn({ state: ticket.state, code: "c" }, yes)
    clock.now += 13 * 60 * 60_000
    answer = { ok: false, error: "invalid_refresh_token" }
    expect(await failure(vault.call(connector, "slack", OWNER, { name: "echo", arguments: {} }, { signal }))).toMatchObject({ code: "EXPIRED" })
    expect(await vault.connections()).toMatchObject([{ state: "expired", problem: "Slack ended this sign-in. Connect again." }])
  })

  it("goes to no address but Slack's", async () => {
    const { vault } = await slackFixture(() => ({}))
    expect(await failure(begin(vault, { ...connector, services: [{ slug: "slack", label: "Slack", url: "https://mcp.example.com/mcp" }] }))).toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("what is on disk", () => {
  it("shows no token, secret or account", async () => {
    const dir = join(await temporaryDir(), "vault")
    await mkdir(dir)
    const provider = await startProvider()
    const vault = await openVault({ dir })
    await connect(vault, provider)
    await vault.close()
    for (const file of await readdir(dir)) {
      const content = await readFile(join(dir, file), "latin1")
      for (const secret of [...provider.validTokens, ...provider.validRefreshTokens]) expect(content).not.toContain(secret)
    }
  })
})
