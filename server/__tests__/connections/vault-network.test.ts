// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import type { LookupAddress } from "node:dns"
import { createServer, type AddressInfo } from "node:net"
import { createServer as createTlsServer } from "node:tls"

import { createReach, systemNetwork } from "../../connections/vault/network"
import { connectTo, createSmallRequests, type Incoming, type Outgoing } from "../../connections/vault/smallRequest"
import { VaultError, type CredentialOwner } from "../../connections/vault/types"
import {
  answerMcp,
  fetchThrough,
  openTestVault,
  publicLookup,
  sendJson,
  startProvider,
  startServer,
  testConnector,
  yes,
  type FakeServer,
  type RpcMessage,
} from "./vaultFixture"

const OWNER: CredentialOwner = { type: "user", userId: "u1" }
const SERVICE = "https://mcp.example.com/mcp"

function addresses(...list: string[]): LookupAddress[] {
  return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
}

function reach(names: Record<string, LookupAddress[]>, holdsCertificate = async () => false) {
  const lookup = vi.fn(async (hostname: string) => {
    if (!names[hostname]) throw new Error("ENOTFOUND")
    return names[hostname]
  })
  const check = createReach({ lookup, holdsCertificate })
  return {
    lookup,
    to: (url: string, ...configured: string[]) => check(new URL(url), configured.map((href) => new URL(href))),
  }
}

describe("where a service may send the vault", () => {
  const PUBLIC = addresses("93.184.216.34")

  it("refuses a name that leads inside this computer or its network", async () => {
    for (const inside of [
      "127.0.0.1", "127.8.9.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
      "224.0.0.1", "240.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "ff02::1",
      "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::",
    ]) {
      const { to } = reach({ "sso.example.net": addresses(inside), "mixed.example.net": addresses("93.184.216.34", inside), "mcp.example.com": PUBLIC })
      for (const url of ["https://sso.example.net/token", "https://mixed.example.net/token"]) {
        await expect(to(url, SERVICE), `${url} at ${inside}`).rejects.toMatchObject({ problem: "inside" })
      }
    }
  })

  it("refuses the same written as an address", async () => {
    const { to, lookup } = reach({ "mcp.example.com": PUBLIC })
    for (const url of [
      "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://10.0.0.1/", "https://[::1]/", "https://[::ffff:10.0.0.1]/",
      "https://[fe80::1]/", "https://0.0.0.0/", "https://169.254.169.254/latest/meta-data",
    ]) {
      await expect(to(url, SERVICE), url).rejects.toMatchObject({ problem: "inside" })
    }
    expect(lookup.mock.calls.every(([hostname]) => hostname === "mcp.example.com")).toBe(true)
  })

  it("allows public addresses, asking for them every time", async () => {
    const { to, lookup } = reach({ "sso.example.net": addresses("93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946") })
    expect(await to("https://sso.example.net/token", SERVICE)).toEqual(addresses("93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"))
    await to("https://sso.example.net/token", SERVICE)
    expect(lookup).toHaveBeenCalledTimes(2)
    await expect(to("https://nowhere.example.net/", SERVICE)).rejects.toMatchObject({ problem: "unreachable" })
  })

  it("leaves the address an admin set up alone, wherever it is", async () => {
    const { to } = reach({ "mcp.example.com": addresses("10.0.0.5", "127.0.0.1") })
    expect(await to("https://mcp.example.com/.well-known/oauth-protected-resource", SERVICE)).toEqual(addresses("10.0.0.5", "127.0.0.1"))
    expect(await to("http://127.0.0.1:4000/token", "http://127.0.0.1:3000/mcp")).toEqual(addresses("127.0.0.1"))
    expect(await to("https://[fd00::5]/token", "https://[fd00::5]:8443/mcp")).toEqual(addresses("fd00::5"))
  })

  it("lets a service on the network name what is on the network, and one on this computer anything here", async () => {
    const names = { "sso.lan.example": addresses("10.0.0.6"), "here.example": addresses("127.0.0.1"), "zero.example": addresses("0.0.0.0") }
    const { to } = reach(names)
    await to("https://sso.lan.example/token", "https://10.0.0.5/mcp")
    await expect(to("https://here.example/token", "https://10.0.0.5/mcp")).rejects.toMatchObject({ problem: "inside" })
    await expect(to("https://zero.example/token", "https://10.0.0.5/mcp")).rejects.toMatchObject({ problem: "inside" })
    await to("https://here.example/token", "http://127.0.0.1:3000/mcp")
    await to("https://sso.lan.example/token", "http://127.0.0.1:3000/mcp")
  })

  it("does not take a name server's word for a service being on the network", async () => {
    const names = { "mcp.example.com": addresses("10.0.0.5"), "sso.example.net": addresses("10.0.0.6") }
    const asked: [string, string][] = []
    const holds = (held: boolean) => async (url: URL, address: string) => {
      asked.push([url.hostname, address])
      return held
    }
    const rebound = createReach({ lookup: async (hostname) => names[hostname as keyof typeof names], holdsCertificate: holds(false) })
    await expect(rebound(new URL("https://sso.example.net/"), [new URL(SERVICE)])).rejects.toMatchObject({ problem: "inside" })
    const real = createReach({ lookup: async (hostname) => names[hostname as keyof typeof names], holdsCertificate: holds(true) })
    await real(new URL("https://sso.example.net/"), [new URL(SERVICE)])
    expect(asked).toEqual([["mcp.example.com", "10.0.0.5"], ["mcp.example.com", "10.0.0.5"]])

    const second = createReach({
      lookup: async (hostname) => (hostname === "mcp.example.com" ? addresses("10.0.0.4", "10.0.0.5") : names["sso.example.net"]),
      holdsCertificate: async (_url, address) => address === "10.0.0.5",
    })
    await second(new URL("https://sso.example.net/"), [new URL(SERVICE)])

    // Partly public is not on the network, whatever it proves.
    const partly = createReach({ lookup: async (hostname) => (hostname === "mcp.example.com" ? addresses("10.0.0.5", "93.184.216.34") : names["sso.example.net"]), holdsCertificate: holds(true) })
    await expect(partly(new URL("https://sso.example.net/"), [new URL(SERVICE)])).rejects.toMatchObject({ problem: "inside" })
  })

  it("believes no certificate it did not see", async () => {
    const plain = createServer((socket) => socket.on("error", () => {}).resume().end("not tls"))
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve))
    const { port } = plain.address() as AddressInfo
    expect(await systemNetwork.holdsCertificate(new URL(`https://mcp.example.com:${port}/mcp`), "127.0.0.1")).toBe(false)
    await new Promise((resolve) => plain.close(resolve))
    expect(await systemNetwork.holdsCertificate(new URL(`https://mcp.example.com:${port}/mcp`), "127.0.0.1")).toBe(false)
  })
})

/** A certificate for `name` that nobody vouches for. */
function selfSigned(name: string): { key: string; cert: string } {
  const der = (tag: number, ...parts: (Buffer | string)[]): Buffer => {
    const content = Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)))
    const { length } = content
    const prefix = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255]
    return Buffer.concat([Buffer.from([tag, ...prefix]), content])
  }
  const sequence = (...parts: Buffer[]) => der(0x30, ...parts)
  const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"))
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const algorithm = sequence(oid("2a8648ce3d040302"))
  const subject = sequence(der(0x31, sequence(oid("550403"), der(0x0c, name))))
  const alternative = sequence(oid("551d11"), der(0x04, sequence(der(0x82, name))))
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    algorithm,
    subject,
    sequence(der(0x17, "200101000000Z"), der(0x17, "490101000000Z")),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(alternative)),
  )
  const certificate = sequence(body, algorithm, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)))
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`,
  }
}

describe("connecting to the address that was checked", () => {
  const HERE = { address: "127.0.0.1", family: 4 }
  const never = async () => Promise.reject(new Error("There is nothing to choose between"))

  function send(url: string, address: LookupAddress, outgoing: Partial<Outgoing> = {}) {
    return connectTo(new URL(url), address, { method: "GET", headers: {}, signal: new AbortController().signal, ...outgoing })
  }

  async function textOf({ body }: Incoming): Promise<string> {
    const parts: Uint8Array[] = []
    for await (const part of body) parts.push(part)
    return Buffer.concat(parts).toString("utf-8")
  }

  it("asks no name server, and is the URL's host in every other respect", async () => {
    const server = await startServer((received, res) => sendJson(res, received, 201, { "x-one": "1" }))
    const { port } = new URL(server.url)
    const answer = await send(`http://no-such-name.invalid:${port}/a/b?c=%20d`, HERE, { method: "POST", headers: { accept: "application/json" }, body: "ü=1" })
    expect(answer.status).toBe(201)
    expect(answer.headers.get("x-one")).toBe("1")
    expect(JSON.parse(await textOf(answer))).toMatchObject({ method: "POST", path: "/a/b?c=%20d", body: "ü=1", headers: { host: `no-such-name.invalid:${port}`, "content-length": "4" } })
  })

  it("names the URL's host in the TLS handshake", async () => {
    const hellos: string[] = []
    // The name is in the clear in a handshake's first message.
    const server = createServer((socket) => socket.on("error", () => {}).on("data", (hello) => {
      hellos.push(hello.toString("latin1"))
      socket.destroy()
    }))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `https://sso.example.net:${(server.address() as AddressInfo).port}/token`
    await expect(send(url, HERE)).rejects.toThrow()
    await systemNetwork.holdsCertificate(new URL(url), "127.0.0.1")
    expect(hellos).toHaveLength(2)
    for (const hello of hellos) expect(hello).toContain("sso.example.net")
    await new Promise((resolve) => server.close(resolve))
  })

  it("sends nothing to what does not prove it is the URL's host", async () => {
    let received = 0
    const server = createTlsServer(selfSigned("sso.example.net"), (socket) => socket.on("error", () => {}).on("data", () => {
      received += 1
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
    }))
    server.on("tlsClientError", () => {})
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const url = `https://sso.example.net:${port}/token`
    await expect(send(url, HERE, { method: "POST", body: "client_secret=s" })).rejects.toThrow()
    expect(await systemNetwork.holdsCertificate(new URL(url), "127.0.0.1")).toBe(false)
    expect(received).toBe(0)
    await new Promise((resolve) => server.close(resolve))
  })

  it("follows nothing, stops when told to, and reads no more than it should", async () => {
    const server = await startServer((received, res) => {
      if (received.path === "/silent") return
      if (received.path === "/moved") return res.writeHead(302, { location: "/elsewhere" }).end()
      res.writeHead(200).end("x".repeat(2 * 1024 * 1024))
    })
    expect(await send(`${server.url}/moved`, HERE)).toMatchObject({ status: 302 })
    expect(server.to("/elsewhere")).toEqual([])

    const request = createSmallRequests({ accepts: systemNetwork.accepts, connect: connectTo, reach: async () => [HERE] })
    const url = (path: string) => new URL(server.url + path)
    await expect(request(url("/silent"), [], { timeoutMs: 100 })).rejects.toMatchObject({ problem: "timeout" })
    await expect(request(url("/large"), [], { timeoutMs: 5_000 })).rejects.toMatchObject({ problem: "too-large" })
    await expect(request(url("/moved"), [], { timeoutMs: 5_000 })).rejects.toMatchObject({ problem: "redirect" })
  })

  it("connects where each hop was checked to lead", async () => {
    const at: [string, string][] = []
    const request = createSmallRequests({
      accepts: never,
      reach: async (url) => addresses(url.hostname === "one.example" ? "192.0.2.1" : "192.0.2.2"),
      connect: async (url, { address }) => {
        at.push([url.href, address])
        const headers = new Headers(url.hostname === "one.example" ? { location: "https://two.example/b" } : {})
        return { status: url.hostname === "one.example" ? 307 : 200, headers, body: (async function* () {})() }
      },
    })
    await request(new URL("https://one.example/a"), [], { timeoutMs: 1_000, redirects: 1 })
    expect(at).toEqual([["https://one.example/a", "192.0.2.1"], ["https://two.example/b", "192.0.2.2"]])
  })

  it("goes to the next address when nothing answers at one, and to the first when nothing does anywhere", async () => {
    const open = new Set(["192.0.2.3"])
    const tried: string[] = []
    const at: string[] = []
    const request = createSmallRequests({
      accepts: async ({ address }, port) => {
        tried.push(`${address} ${port}`)
        return open.has(address)
      },
      reach: async () => addresses("192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"),
      connect: async (_url, { address }) => {
        at.push(address)
        return { status: 200, headers: new Headers(), body: (async function* () {})() }
      },
    })
    await request(new URL("https://one.example/a"), [], { timeoutMs: 1_000 })
    expect(tried).toEqual(["192.0.2.1 443", "192.0.2.2 443", "192.0.2.3 443"])
    open.clear()
    await request(new URL("https://one.example:8443/a"), [], { timeoutMs: 1_000 })
    expect(tried.at(-1)).toBe("192.0.2.4 8443")
    expect(at).toEqual(["192.0.2.3", "192.0.2.1"])
  })

  it("never sends a request again, however it failed", async () => {
    const connect = vi.fn(async (): Promise<Incoming> => {
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
    })
    const request = createSmallRequests({ accepts: async () => true, connect, reach: async () => addresses("192.0.2.1", "192.0.2.2") })
    await expect(request(new URL("https://one.example/token"), [], { method: "POST", body: "refresh_token=r", timeoutMs: 1_000 })).rejects.toMatchObject({ problem: "unreachable" })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("sends nothing once its time is up, however long finding an address took", async () => {
    const connect = vi.fn()
    let found: ((accepted: boolean) => void) | null = null
    const request = createSmallRequests({
      accepts: () => new Promise((resolve) => { found = resolve }),
      connect,
      reach: async () => addresses("192.0.2.1", "192.0.2.2"),
    })
    await expect(request(new URL("https://one.example/token"), [], { timeoutMs: 50 })).rejects.toMatchObject({ problem: "timeout" })
    found!(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(connect).not.toHaveBeenCalled()
  })

  it("tells where something answers without sending it anything", async () => {
    let received = 0
    const server = createServer((socket) => socket.on("error", () => {}).on("data", () => { received += 1 }))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    expect(await systemNetwork.accepts(HERE, port)).toBe(true)
    await new Promise((resolve) => server.close(resolve))
    expect(await systemNetwork.accepts(HERE, port)).toBe(false)
    expect(received).toBe(0)
  })

  it("refreshes through the address that answers, once", async () => {
    const provider = await startProvider()
    const clock = { now: 1_000_000_000_000 }
    const port = Number(new URL(provider.url).port)
    const vault = await openTestVault({
      now: () => clock.now,
      // Nothing listens on this computer's IPv6 side of the port.
      lookup: async () => addresses("::1", "127.0.0.1"),
    })
    const url = `http://localhost:${port}`
    const named = testConnector({ services: [{ slug: "main", label: "Main", url: `${url}/mcp` }] })
    const ticket = await vault.beginSignIn({ connector: named, owner: OWNER, returnTo: { type: "callback", redirectUri: "https://cogpit.example.com/cb" } })
    await vault.finishSignIn({ ...provider.approve(ticket.url), iss: url }, yes)
    clock.now += 2 * 60 * 60_000
    await vault.call(named, "main", OWNER, { name: "echo", arguments: {} }, { signal: new AbortController().signal })
    expect(provider.tokenForms().map((form) => form.get("grant_type"))).toEqual(["authorization_code", "refresh_token"])
  })

  it("follows a redirect to nothing but https", async () => {
    const connect = vi.fn(async (_url: URL, _address: LookupAddress): Promise<Incoming> => (
      { status: 302, headers: new Headers({ location }), body: (async function* () {})() }
    ))
    let location = ""
    const request = createSmallRequests({ accepts: never, connect, reach: async () => [HERE] })
    for (const refused of ["http://two.example/b", "http://127.0.0.1/b", "https://user:pass@two.example/", "ftp://two.example/", "http://[bad"]) {
      location = refused
      connect.mockClear()
      await expect(request(new URL("https://one.example/a"), [], { timeoutMs: 1_000, redirects: 3 }), refused).rejects.toMatchObject({ problem: "redirect" })
      expect(connect).toHaveBeenCalledTimes(1)
    }
  })

  it("is the only way a sign-in's requests go out", async () => {
    const at: string[] = []
    const service = "https://mcp.example.com/mcp"
    const vault = await openTestVault({
      fetch: async () => new Response(null, { status: 401 }),
      lookup: async (hostname) => addresses(hostname === "sso.example.net" ? "93.184.216.9" : "93.184.216.8"),
      connect: async (url, { address }) => {
        at.push(`${address} ${url.hostname}${url.pathname}`)
        const answer = url.pathname.includes("protected-resource")
          ? { resource: service, authorization_servers: ["https://sso.example.net"] }
          : url.pathname === "/register"
            ? { client_id: "client-1" }
            : { issuer: "https://sso.example.net", authorization_endpoint: "https://sso.example.net/a", token_endpoint: "https://sso.example.net/token", registration_endpoint: "https://sso.example.net/register", code_challenge_methods_supported: ["S256"] }
        return { status: 200, headers: new Headers(), body: (async function* () { yield Buffer.from(JSON.stringify(answer)) })() }
      },
    })
    await vault.beginSignIn({ connector: testConnector({ services: [{ slug: "main", label: "Main", url: service }] }), owner: OWNER, returnTo: { type: "callback", redirectUri: "https://cogpit.example.com/cb" } })
    expect(at).toEqual([
      "93.184.216.8 mcp.example.com/.well-known/oauth-protected-resource/mcp",
      "93.184.216.9 sso.example.net/.well-known/oauth-authorization-server",
      "93.184.216.9 sso.example.net/register",
    ])
  })
})

describe("a sign-in that leads inside", () => {
  const connector = testConnector({ services: [{ slug: "main", label: "Main", url: SERVICE }] })
  const SSO = "https://sso.example.net"

  interface Setup {
    server: FakeServer
    /** Where each host leads; everything else is public. */
    places: Map<string, LookupAddress[]>
    lookup(hostname: string): Promise<LookupAddress[]>
    clock: { now: number }
  }

  async function setup(metadata: Record<string, unknown> = {}): Promise<Setup> {
    const places = new Map<string, LookupAddress[]>()
    const server = await startServer((received, res) => {
      const [, host, ...rest] = received.path.split("/")
      const path = `/${rest.join("/")}`
      if (path.startsWith("/.well-known/oauth-protected-resource")) return sendJson(res, { resource: SERVICE, authorization_servers: [SSO] })
      if (path === "/.well-known/oauth-authorization-server") {
        return sendJson(res, {
          issuer: `https://${host}`, authorization_endpoint: `${SSO}/authorize`, token_endpoint: `${SSO}/token`, registration_endpoint: `${SSO}/register`,
          revocation_endpoint: `${SSO}/revoke`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], ...metadata,
        })
      }
      if (path === "/register") return sendJson(res, { client_id: "client-1" }, 201)
      if (path === "/token") return sendJson(res, { access_token: "access-token-1", token_type: "bearer", refresh_token: "refresh-token-1", expires_in: 3600 })
      if (path === "/redirects") return res.writeHead(302, { location: "https://inside.example.net/x" }).end()
      if (path === "/mcp" && received.body) return answerMcp(JSON.parse(received.body) as RpcMessage, res)
      sendJson(res, {}, 404)
    })
    return { server, places, clock: { now: 1_000_000_000_000 }, lookup: async (hostname) => places.get(hostname) ?? await publicLookup() }
  }

  const open = ({ server, lookup, clock }: Setup) => openTestVault({ fetch: fetchThrough(server), lookup, holdsCertificate: async () => false, now: () => clock.now })
  const begin = (vault: Awaited<ReturnType<typeof open>>) => vault.beginSignIn({ connector, owner: OWNER, returnTo: { type: "callback", redirectUri: "https://cogpit.example.com/cb" } })
  const to = (server: FakeServer, path: string) => server.received.filter((entry) => entry.path === path)
  const failure = async (attempt: Promise<unknown>) => {
    const error: unknown = await attempt.then(() => null, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(VaultError)
    return error as VaultError
  }

  it("is refused before anything is sent there, at every step", async () => {
    const at = await setup()
    const vault = await open(at)
    const inside = addresses("192.168.1.10")

    at.places.set("sso.example.net", inside)
    const refused = await failure(begin(vault))
    expect(refused).toMatchObject({ code: "UPSTREAM" })
    expect(refused.message).toContain("inside this computer's own network")
    expect(at.server.received.filter(({ path }) => path.startsWith("/sso.example.net/"))).toEqual([])

    at.places.delete("sso.example.net")
    const ticket = await begin(vault)
    at.places.set("sso.example.net", inside)
    expect(await failure(vault.finishSignIn({ state: ticket.state, code: "c" }, yes))).toMatchObject({ code: "UPSTREAM" })
    expect(to(at.server, "/sso.example.net/token")).toEqual([])

    at.places.delete("sso.example.net")
    const second = await begin(vault)
    await vault.finishSignIn({ state: second.state, code: "c" }, yes)
    at.clock.now += 2 * 60 * 60_000
    at.places.set("sso.example.net", inside)
    const call = () => vault.call(connector, "main", OWNER, { name: "echo", arguments: {} }, { signal: new AbortController().signal })
    expect(await failure(call())).toMatchObject({ code: "UPSTREAM" })
    expect(to(at.server, "/sso.example.net/token")).toHaveLength(1)
    expect(await vault.connections()).toMatchObject([{ state: "connected" }])

    await vault.disconnect(connector.id, OWNER)
    await vault.close()
    expect(to(at.server, "/sso.example.net/revoke")).toEqual([])
  })

  it("is refused when it registers inside, or redirects there", async () => {
    const registers = await setup({ registration_endpoint: "https://inside.example.net/register" })
    registers.places.set("inside.example.net", addresses("10.0.0.1"))
    expect(await failure(begin(await open(registers)))).toMatchObject({ code: "UPSTREAM" })

    const server = await startServer((_received, res) => res.writeHead(302, { location: "https://inside.example.net/x" }).end())
    const redirecting = { ...registers, server }
    expect(await failure(begin(await open(redirecting)))).toMatchObject({ code: "UPSTREAM" })
    expect(server.received.some(({ path }) => path.startsWith("/inside.example.net/"))).toBe(false)
  })
})
