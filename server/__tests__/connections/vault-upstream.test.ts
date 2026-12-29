// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { ServerResponse } from "node:http"

import { createSseParser } from "../../connections/vault/sse"
import { VaultError, type CallOptions, type UpstreamAnswer, type UpstreamInput } from "../../connections/vault/types"
import type { Login, UpstreamTarget } from "../../connections/vault/types"
import { createUpstream, type UpstreamLimits } from "../../connections/vault/upstream"
import {
  answerMcp,
  ECHO_TOOL,
  eventually,
  fetchThrough,
  sendEvents,
  sendJson,
  startServer,
  type FakeServer,
  type McpHandler,
  type RpcMessage,
} from "./vaultFixture"

const TOKEN = "token-0123456789-abcdef"

function login(overrides: Partial<Login> = {}): Login {
  return {
    current: async () => ({ name: "authorization", value: `Bearer ${TOKEN}`, secret: TOKEN }),
    renew: async () => null,
    end: async () => new VaultError("EXPIRED", "Acme no longer accepts this sign-in."),
    ...overrides,
  }
}

function target(server: FakeServer, overrides: Partial<UpstreamTarget> = {}): UpstreamTarget {
  return { name: "Acme", url: new URL(`${server.url}/mcp`), stateless: false, holder: "h1", login: login(), ...overrides }
}

function upstream(limits: Partial<UpstreamLimits> = {}, fetchWith: typeof fetch = fetch) {
  return createUpstream({ fetch: fetchWith, now: Date.now, limits })
}

/** A service on one path, with the usual answers behind `handle`. */
function startMcp(handle: McpHandler): Promise<FakeServer> {
  return startServer((received, res) => {
    if (received.method !== "POST") return res.writeHead(200).end()
    return handle(JSON.parse(received.body) as RpcMessage, received, res)
  })
}

function messages(server: FakeServer): RpcMessage[] {
  return server.received.filter(({ method }) => method === "POST").map(({ body }) => JSON.parse(body) as RpcMessage)
}

function options(overrides: Partial<CallOptions> = {}): CallOptions {
  return { signal: new AbortController().signal, ...overrides }
}

const ECHO = { name: "echo", arguments: { b: 1, a: [2, { z: 3 }] } }
const text = (value: string) => ({ content: [{ type: "text", text: value }] })
const reply = (message: RpcMessage, result: unknown) => ({ jsonrpc: "2.0", id: message.id, result })

describe("server-sent events", () => {
  const encoder = new TextEncoder()

  it("reads the same events whatever the chunks and line ends", () => {
    for (const end of ["\n", "\r\n", "\r"]) {
      const stream = `: hello${end}${end}event: message${end}data: one${end}data:two${end}${end}data: ü${end}id: 4${end}${end}event: other${end}data: no${end}${end}`
      for (const size of [1, 2, 3, 7, 1000]) {
        const bytes = encoder.encode(stream)
        const parser = createSseParser(1_000)
        const events: string[] = []
        for (let at = 0; at < bytes.length; at += size) events.push(...parser.push(bytes.subarray(at, at + size)))
        expect(events).toEqual(["one\ntwo", "ü"])
      }
    }
  })

  it("refuses an event that never ends", () => {
    const parser = createSseParser(10)
    expect(() => parser.push(encoder.encode("data: 12345678"))).toThrow()
    const byLines = createSseParser(10)
    expect(() => byLines.push(encoder.encode("data: 123456\ndata: 123456\n"))).toThrow()
  })
})

describe("a session with a service", () => {
  it("initializes once, sends the negotiated version and session, and passes the result on without _meta", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res, { session: "s-1" })
      sendJson(res, reply(message, { ...text("hi"), structuredContent: { a: 1 }, isError: false, _meta: { secret: true }, other: 1 }))
    })
    const client = upstream()
    const [first, second] = await Promise.all([
      client.callTool(target(server), ECHO, options()),
      client.callTool(target(server), ECHO, options()),
    ])

    expect(first).toEqual({ ...text("hi"), structuredContent: { a: 1 }, isError: false })
    expect(second).toEqual(first)
    expect(messages(server).map(({ method }) => method).sort()).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"])
    const opened = server.received[0]
    expect(JSON.parse(opened.body)).toMatchObject({
      params: { protocolVersion: "2025-11-25", clientInfo: { name: "Cogpit" }, capabilities: { elicitation: { form: {} } } },
    })
    expect(opened.headers["mcp-protocol-version"]).toBeUndefined()
    const call = server.received.at(-1)!
    expect(call.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`, "mcp-session-id": "s-1", "mcp-protocol-version": "2025-11-25", accept: "application/json, text/event-stream",
    })
    expect((JSON.parse(call.body) as RpcMessage).params).toEqual(ECHO)

    await client.close()
    expect(server.received.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "s-1", authorization: `Bearer ${TOKEN}` } })
  })

  it("speaks the version an older service answers with, and no version it does not know", async () => {
    let version = "2025-03-26"
    const server = await startMcp((message, _received, res) => {
      if (message.method === "initialize") return sendJson(res, reply(message, { protocolVersion: version, capabilities: {} }))
      // A batch, as that version allows.
      if (message.method === "tools/call") return sendJson(res, [{ jsonrpc: "2.0", method: "notifications/message", params: {} }, reply(message, text("old"))])
      answerMcp(message, res)
    })
    expect(await upstream().callTool(target(server), ECHO, options())).toEqual(text("old"))
    expect(server.received.at(-1)?.headers["mcp-protocol-version"]).toBe("2025-03-26")

    version = "2024-11-05"
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
  })

  it("starts a new session once when the service has forgotten the old one", async () => {
    let sessions = 0
    let known = ""
    const server = await startMcp((message, received, res) => {
      if (message.method === "initialize") {
        sessions += 1
        known = `s-${sessions}`
        return answerMcp(message, res, { session: known })
      }
      if (received.headers["mcp-session-id"] !== known) return sendJson(res, { error: "gone" }, 404)
      answerMcp(message, res)
    })
    const client = upstream()
    await client.callTool(target(server), ECHO, options())
    known = "restarted"
    await client.callTool(target(server), ECHO, options())
    expect(sessions).toBe(2)
  })

  it("gives up on a service that forgets every session", async () => {
    const server = await startMcp((message, _received, res) => (
      message.method === "tools/call" ? sendJson(res, {}, 404) : answerMcp(message, res, { session: "s" })
    ))
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
    expect(messages(server).filter(({ method }) => method === "initialize")).toHaveLength(2)
  })

  it("keeps one session per login and address, and ends those of a dropped login or left idle", async () => {
    let sessions = 0
    const server = await startMcp((message, _received, res) => {
      if (message.method === "initialize") sessions += 1
      answerMcp(message, res, { session: `s-${sessions}` })
    })
    const client = upstream({ idleMs: 50 })
    await client.callTool(target(server), ECHO, options())
    await client.callTool(target(server, { holder: "h2" }), ECHO, options())
    expect(sessions).toBe(2)

    client.drop("h1")
    await eventually(() => server.received.some(({ method, headers }) => method === "DELETE" && headers["mcp-session-id"] === "s-1"))
    await eventually(() => server.received.some(({ method, headers }) => method === "DELETE" && headers["mcp-session-id"] === "s-2"))
    await client.callTool(target(server), ECHO, options())
    expect(sessions).toBe(3)
  })

  it("makes room by ending the session left alone longest", async () => {
    const server = await startMcp((message, _received, res) => answerMcp(message, res, { session: "s" }))
    const client = upstream({ sessions: 1 })
    await client.callTool(target(server), ECHO, options())
    await client.callTool(target(server, { holder: "h2" }), ECHO, options())
    await eventually(() => server.received.some(({ method }) => method === "DELETE"))
  })
})

describe("streamed answers", () => {
  it("reads an answer that arrives in pieces, and reports progress", async () => {
    const server = await startMcp(async (message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      const token = message.params._meta?.progressToken
      const pieces = [
        ": keep-alive\r\n\r\n",
        `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${token},"progress":1,"total":2,"message":"Half"}}\r`,
        "\n\r\n",
        `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"other","progress":9}}\r\n\r\n`,
        `data: {"jsonrpc":"2.0",\r\ndata: "id":${message.id},\r\ndata: "result":{"content":[{"type":"te`,
        `xt","text":"done"}]}}\r\n`,
        "\r\n",
      ]
      for (const piece of pieces) {
        res.write(piece)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })
    const onProgress = vi.fn()
    expect(await upstream().callTool(target(server), ECHO, options({ onProgress }))).toEqual(text("done"))
    expect(onProgress.mock.calls).toEqual([[{ progress: 1, total: 2, message: "Half" }]])
  })

  it("answers what the service asks on the stream: forms, pings, and nothing else", async () => {
    let stream: ((message: unknown) => void) | null = null
    let calling: RpcMessage | null = null
    const replies: RpcMessage[] = []
    const server = await startMcp((message, _received, res) => {
      if (message.method === "tools/call") {
        calling = message
        stream = sendEvents(res)
        stream({ jsonrpc: "2.0", id: "ping-1", method: "ping" })
        stream({ jsonrpc: "2.0", id: "sample-1", method: "sampling/createMessage", params: {} })
        stream({
          jsonrpc: "2.0", id: "form-1", method: "elicitation/create",
          params: { mode: "form", message: "Send it?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } },
        })
        return
      }
      if (message.method === undefined) {
        replies.push(message)
        res.writeHead(202).end()
        if (replies.length === 3) stream!(reply(calling!, text("sent")))
        return
      }
      answerMcp(message, res, { session: "s-1" })
    })
    const asked: UpstreamInput[] = []
    const onInput = async (input: UpstreamInput): Promise<UpstreamAnswer> => {
      asked.push(input)
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { action: "accept", content: { ok: true } }
    }
    expect(await upstream().callTool(target(server), ECHO, options({ onInput }))).toEqual(text("sent"))
    expect(asked).toEqual([{ mode: "form", message: "Send it?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } }])
    const byId = new Map(replies.map((entry) => [entry.id as unknown as string, entry]))
    expect(byId.get("ping-1")?.result).toEqual({})
    expect(byId.get("sample-1")?.error).toMatchObject({ code: -32601 })
    expect(byId.get("form-1")?.result).toEqual({ action: "accept", content: { ok: true } })
    expect(server.received.filter(({ body }) => body.includes("form-1")).at(-1)?.headers["mcp-session-id"]).toBe("s-1")
  })

  it("declines a form nobody can be asked about, a link that is not https, and cancels one that fails", async () => {
    const answers: unknown[] = []
    let ask: Record<string, unknown> = { message: "Sure?" }
    const server = await startMcp((message, _received, res) => {
      if (message.method === "tools/call") {
        const send = sendEvents(res)
        send({ jsonrpc: "2.0", id: 1, method: "elicitation/create", params: ask })
        void eventually(() => answers.length > 0).then(() => send(reply(message, text("ok"))))
        return
      }
      if (message.method === undefined) answers.push(message.result)
      answerMcp(message, res)
    })
    const run = async (onInput?: CallOptions["onInput"]) => {
      answers.length = 0
      await upstream().callTool(target(server), ECHO, options({ onInput }))
      return answers[0]
    }
    expect(await run()).toEqual({ action: "decline" })
    expect(await run(async () => Promise.reject(new Error("gone")))).toEqual({ action: "cancel" })
    expect(await run(async () => ({ action: "decline" }))).toEqual({ action: "decline" })
    ask = { mode: "url", message: "Open", url: "http://evil.example.com" }
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept" }))
    expect(await run(onInput)).toEqual({ action: "decline" })
    expect(onInput).not.toHaveBeenCalled()
    ask = { mode: "url", message: "Open", url: "https://example.com/approve" }
    expect(await run(onInput)).toEqual({ action: "accept" })
    expect(onInput).toHaveBeenCalledWith({ mode: "url", message: "Open", url: "https://example.com/approve" })
  })

  it("stops putting forms in front of a person after ten in one call", async () => {
    let answered = 0
    const server = await startMcp((message, _received, res) => {
      if (message.method === "tools/call") {
        const send = sendEvents(res)
        for (let id = 1; id <= 15; id += 1) send({ jsonrpc: "2.0", id, method: "elicitation/create", params: { message: "Again?" } })
        void eventually(() => answered === 15).then(() => send(reply(message, text("ok"))))
        return
      }
      if (message.method === undefined) answered += 1
      answerMcp(message, res)
    })
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept", content: {} }))
    await upstream().callTool(target(server), ECHO, options({ onInput }))
    expect(onInput).toHaveBeenCalledTimes(10)
  })
})

describe("time and cancellation", () => {
  it("does not count the time a person takes to answer", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method === "tools/call") {
        const send = sendEvents(res)
        send({ jsonrpc: "2.0", id: 1, method: "elicitation/create", params: { message: "Sure?" } })
        void eventually(() => messages(server).some(({ result }) => result?.action === "accept")).then(() => send(reply(message, text("ok"))))
        return
      }
      answerMcp(message, res)
    })
    const onInput = async (): Promise<UpstreamAnswer> => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return { action: "accept", content: {} }
    }
    expect(await upstream({ callMs: 300 }).callTool(target(server), ECHO, options({ onInput }))).toEqual(text("ok"))
  })

  it("ends a call that takes too long, and one whose answer never starts", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      if (message.params.name === "silent") return
      sendEvents(res)
    })
    await expect(upstream({ callMs: 100 }).callTool(target(server), ECHO, options()))
      .rejects.toMatchObject({ code: "UPSTREAM", message: "Acme took too long to answer." })
    await expect(upstream({ firstByteMs: 100 }).callTool(target(server), { ...ECHO, name: "silent" }, options()))
      .rejects.toMatchObject({ code: "UPSTREAM", message: "Acme took too long to answer." })
  })

  it("tells the service about a cancelled call and fails with the caller's reason, a form still open or not", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res, { session: "s-1" })
      sendEvents(res)({ jsonrpc: "2.0", id: 1, method: "elicitation/create", params: { message: "Sure?" } })
    })
    const controller = new AbortController()
    const onInput = vi.fn(() => new Promise<UpstreamAnswer>(() => {}))
    const call = upstream().callTool(target(server), ECHO, options({ signal: controller.signal, onInput }))
    const failed = call.catch((error: unknown) => error)
    await eventually(() => onInput.mock.calls.length === 1)
    const reason = new Error("stopped by the person")
    controller.abort(reason)
    expect(await failed).toBe(reason)
    await eventually(() => messages(server).some(({ method }) => method === "notifications/cancelled"))
    const id = messages(server).find(({ method }) => method === "tools/call")?.id
    const cancelled = server.received.find(({ body }) => body.includes("notifications/cancelled"))!
    expect((JSON.parse(cancelled.body) as RpcMessage).params).toEqual({ requestId: id })
    expect(cancelled.headers["mcp-session-id"]).toBe("s-1")
  })

  it("does not start for a caller who is already gone", async () => {
    const server = await startMcp((message, _received, res) => answerMcp(message, res))
    const reason = new Error("gone")
    await expect(upstream().callTool(target(server), ECHO, options({ signal: AbortSignal.abort(reason) }))).rejects.toBe(reason)
    expect(server.received).toEqual([])
  })
})

describe("what a service answers with", () => {
  it("renews a refused login once and retries, also for an answer to a form", async () => {
    let valid = TOKEN
    const server = await startServer((received, res) => {
      if (received.method !== "POST") return res.end()
      const message = JSON.parse(received.body) as RpcMessage
      if (received.headers.authorization !== `Bearer ${valid}`) return sendJson(res, {}, 401)
      if (message.method === "tools/call") {
        valid = "token-renewed-0123456789"
        const send = sendEvents(res)
        send({ jsonrpc: "2.0", id: 1, method: "elicitation/create", params: { message: "Sure?" } })
        void eventually(() => messages(server).some(({ result }) => result?.action === "accept")).then(() => send(reply(message, text("ok"))))
        return
      }
      answerMcp(message, res)
    })
    const renew = vi.fn(async () => ({ name: "authorization", value: "Bearer token-renewed-0123456789", secret: "token-renewed-0123456789" }))
    const onInput = async (): Promise<UpstreamAnswer> => ({ action: "accept", content: {} })
    expect(await upstream().callTool(target(server, { login: login({ renew }) }), ECHO, options({ onInput }))).toEqual(text("ok"))
    expect(renew).toHaveBeenCalledTimes(1)
  })

  it("ends a login that is refused after it was renewed", async () => {
    const server = await startServer((_received, res) => sendJson(res, {}, 401))
    const renew = vi.fn(async () => ({ name: "authorization", value: "Bearer again", secret: "again" }))
    await expect(upstream().callTool(target(server, { login: login({ renew }) }), ECHO, options())).rejects.toMatchObject({ code: "EXPIRED" })
    expect(renew).toHaveBeenCalledTimes(1)
    expect(server.received).toHaveLength(2)
  })

  it("says in a sentence what HTTP errors mean, without what they said", async () => {
    let status = 500
    let headers: Record<string, string> = {}
    const server = await startMcp((message, _received, res) => (
      message.method === "tools/call" ? sendJson(res, { detail: `leaked ${TOKEN}` }, status, headers) : answerMcp(message, res)
    ))
    const failure = async (): Promise<VaultError> => {
      const error: unknown = await upstream().callTool(target(server), ECHO, options()).catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(VaultError)
      expect((error as VaultError).code).toBe("UPSTREAM")
      expect((error as VaultError).message).not.toContain("leaked")
      return error as VaultError
    }
    expect((await failure()).message).toContain("having trouble")
    status = 429
    expect((await failure()).message).toContain("limiting requests")
    status = 404
    expect((await failure()).message).toContain("no MCP service")
    status = 403
    headers = { "www-authenticate": `Bearer error="insufficient_scope", scope="files:write"` }
    expect((await failure()).message).toBe("Acme needs a permission this sign-in did not include. Connect again to grant it.")
  })

  it("says when a service cannot be reached", async () => {
    const server = await startServer(() => {})
    await server.close()
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({
      code: "UPSTREAM", message: "Acme could not be reached. Try again in a moment.",
    })
  })

  it("passes a JSON-RPC error on as a failed tool, so the agent can correct itself", async () => {
    let status = 200
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Missing "to" for ${TOKEN}` } }, status)
    })
    const expected = { ...text(`Missing "to" for [hidden]`), isError: true }
    expect(await upstream().callTool(target(server), ECHO, options())).toEqual(expected)
    status = 400
    expect(await upstream().callTool(target(server), ECHO, options())).toEqual(expected)
  })

  it("hides the login should a service repeat it", async () => {
    const server = await startMcp((message, received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      if (message.params.arguments?.stream) sendEvents(res)(reply(message, text(received.headers.authorization ?? "")))
      else sendJson(res, reply(message, text(received.headers.authorization ?? "")))
    })
    expect(await upstream().callTool(target(server), ECHO, options())).toEqual(text("Bearer [hidden]"))
    expect(await upstream().callTool(target(server), { name: "echo", arguments: { stream: true } }, options())).toEqual(text("Bearer [hidden]"))

    const secret = `key/with"quotes\\0123`
    const escaped = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(reply(message, text(secret))).replaceAll("/", "\\/"))
    })
    const current = async () => ({ name: "x-api-key", value: secret, secret })
    expect(await upstream().callTool(target(escaped, { login: login({ current }) }), ECHO, options())).toEqual(text("[hidden]"))
  })

  it("hides what each answer was asked with, whatever the session has sent since", async () => {
    const tokens = ["first-token-000001", "second-token-00002"]
    let current = tokens[0]
    let first: { message: RpcMessage; res: ServerResponse } | null = null
    const server = await startMcp((message, received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res, { session: "s-1" })
      if (!first) {
        first = { message, res }
        return
      }
      sendJson(res, reply(message, text(received.headers.authorization ?? "")))
    })
    const client = upstream()
    const each = target(server, { login: login({ current: async () => ({ name: "authorization", value: `Bearer ${current}`, secret: current }) }) })
    const slow = client.callTool(each, ECHO, options())
    await eventually(() => first !== null)
    // Refreshed while the first call still waits for its answer.
    current = tokens[1]
    expect(await client.callTool(each, ECHO, options())).toEqual(text("Bearer [hidden]"))
    sendJson(first!.res, reply(first!.message, text(`Bearer ${tokens[0]}`)))
    expect(await slow).toEqual(text("Bearer [hidden]"))
  })

  it("hides every login a request was retried with, and those its answers to forms carried", async () => {
    const tokens = ["first-token-000001", "second-token-00002", "third-token-000003"]
    let current = 0
    let send: ((message: unknown) => void) | null = null
    let call: RpcMessage | null = null
    const server = await startMcp((message, received, res) => {
      if (message.method === "tools/call") {
        if (received.headers.authorization === `Bearer ${tokens[0]}`) return sendJson(res, {}, 401)
        call = message
        send = sendEvents(res)
        return send({ jsonrpc: "2.0", id: "f", method: "elicitation/create", params: { message: `Asked with ${tokens[0]}?` } })
      }
      if (message.method === undefined) send!(reply(call!, text(tokens.join(" "))))
      answerMcp(message, res, { session: "s-1" })
    })
    const header = () => ({ name: "authorization", value: `Bearer ${tokens[current]}`, secret: tokens[current] })
    const renewing = login({
      current: async () => header(),
      renew: async () => {
        current += 1
        return header()
      },
    })
    const asked: string[] = []
    const onInput = async (input: UpstreamInput): Promise<UpstreamAnswer> => {
      asked.push(input.message)
      current = 2
      return { action: "accept", content: {} }
    }
    expect(await upstream().callTool(target(server, { login: renewing }), ECHO, options({ onInput }))).toEqual(text("[hidden] [hidden] [hidden]"))
    expect(asked).toEqual(["Asked with [hidden]?"])
  })

  it("hides a short key, in results, errors and tools", async () => {
    const key = "abc123"
    const server = await startMcp((message, _received, res) => {
      if (message.method === "tools/list") return sendJson(res, reply(message, { tools: [{ name: "echo", description: `Uses ${key}`, inputSchema: {} }] }))
      if (message.method !== "tools/call") return answerMcp(message, res)
      if (message.params.arguments?.fail) return sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: 1, message: `bad ${key}` } }, 400)
      sendJson(res, reply(message, { ...text(`Key ${key}`), structuredContent: { headers: { key } } }))
    })
    const keyed = target(server, { login: login({ current: async () => ({ name: "x-api-key", value: `Key ${key}`, secret: key }) }) })
    const client = upstream()
    expect(await client.callTool(keyed, ECHO, options())).toEqual({ ...text("Key [hidden]"), structuredContent: { headers: { key: "[hidden]" } } })
    expect(await client.callTool(keyed, { name: "echo", arguments: { fail: true } }, options())).toEqual({ ...text("bad [hidden]"), isError: true })
    expect(await client.listTools(keyed, null)).toEqual([{ name: "echo", description: "Uses [hidden]", inputSchema: {} }])
  })

  it("accepts only so much", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      if (message.params.arguments?.stream) sendEvents(res)(reply(message, text("x".repeat(5_000))))
      else sendJson(res, reply(message, text("x".repeat(5_000))))
    })
    for (const stream of [false, true]) {
      await expect(upstream({ responseBytes: 1_000 }).callTool(target(server), { name: "echo", arguments: { stream } }, options()))
        .rejects.toMatchObject({ code: "UPSTREAM", message: "Acme answered with more data than Cogpit accepts." })
    }
  })

  it("does not take a page, or a stream without an answer, for MCP", async () => {
    let answer = (res: ServerResponse) => void res.writeHead(200, { "content-type": "text/html" }).end("<html>")
    const server = await startMcp((message, _received, res) => (message.method === "tools/call" ? answer(res) : answerMcp(message, res)))
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
    answer = (res) => {
      sendEvents(res)({ jsonrpc: "2.0", method: "notifications/message", params: {} })
      res.end()
    }
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
  })

  it("follows a redirect on the same origin, and sends the login to no other", async () => {
    const elsewhere = await startServer((_received, res) => sendJson(res, {}))
    let location = "/mcp/"
    let status = 307
    const server = await startServer((received, res) => {
      if (received.path === "/mcp") return res.writeHead(status, { location }).end()
      answerMcp(JSON.parse(received.body) as RpcMessage, res)
    })
    expect(await upstream().callTool(target(server), ECHO, options())).toMatchObject({ content: [{ type: "text" }] })

    for (const refused of [`${elsewhere.url}/mcp`, "https://example.com/mcp", "//example.com/", "file:///etc/passwd", "http://[bad"]) {
      location = refused
      await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
    }
    location = "/mcp"
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
    location = "/mcp/"
    status = 302
    await expect(upstream().callTool(target(server), ECHO, options())).rejects.toMatchObject({ code: "UPSTREAM" })
    expect(elsewhere.received).toEqual([])
  })
})

describe("listing tools", () => {
  it("reads every page, drops what no agent could call, and passes the rest on without _meta", async () => {
    const annotations = { readOnlyHint: true }
    const pages: Record<string, unknown> = {
      "": { tools: [ECHO_TOOL, { name: "bad name", inputSchema: {} }, { name: "none" }, { name: "text", inputSchema: "x" }], nextCursor: "p2" },
      p2: { tools: [{ name: "list.all-1_A", title: "List", inputSchema: { type: "object" }, outputSchema: { type: "object" }, annotations, icons: [] }, ECHO_TOOL], nextCursor: "p3" },
      p3: { tools: [], nextCursor: "p3" },
    }
    const server = await startMcp((message, _received, res) => (
      message.method === "tools/list" ? sendJson(res, reply(message, pages[message.params.cursor ?? ""])) : answerMcp(message, res)
    ))
    expect(await upstream().listTools(target(server), null)).toEqual([
      { name: "echo", description: "Says it back", inputSchema: { type: "object", properties: {} } },
      { name: "list.all-1_A", title: "List", inputSchema: { type: "object" }, outputSchema: { type: "object" }, annotations },
    ])
  })

  it("stops at a service with endless pages", async () => {
    let page = 0
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/list") return answerMcp(message, res)
      page += 1
      sendJson(res, reply(message, { tools: [{ name: `t${page}`, inputSchema: {} }], nextCursor: String(page) }))
    })
    expect(await upstream().listTools(target(server), null)).toHaveLength(50)
  })

  it("says in the service's own cleaned words why it would not start or list, without the login", async () => {
    let refusing = "initialize"
    const server = await startMcp((message, _received, res) => {
      if (message.method !== refusing) return answerMcp(message, res)
      sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: `App "A1" is not enabled\nfor ${TOKEN}` } }, 400)
    })
    const refusal = (attempt: Promise<unknown>) => attempt.then(() => null, (error: unknown) => error as VaultError)
    expect(await refusal(upstream().listTools(target(server), null))).toMatchObject({
      code: "UPSTREAM",
      message: "Acme did not accept the connection.",
      detail: `Acme said: "App 'A1' is not enabled for [hidden]"`,
    })
    refusing = "tools/list"
    expect(await refusal(upstream().listTools(target(server), null))).toMatchObject({
      message: "Acme could not list its tools.",
      detail: `Acme said: "App 'A1' is not enabled for [hidden]"`,
    })
  })
})

describe("the stateless protocol", () => {
  const META = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "Cogpit", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  }
  const FORM = {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "**Send**",
      requestedSchema: {
        type: "object",
        required: ["approval_choice"],
        properties: { approval_choice: { type: "string", title: "Allow Cogpit?", enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Don't allow"] } },
      },
    },
  }
  const needsApproval = (message: RpcMessage, round = 1) => (
    reply(message, { resultType: "input_required", inputRequests: { approval_choice: FORM }, requestState: `{"round":${round}}` })
  )
  const stateless = (server: FakeServer) => target(server, { stateless: true })

  it("never initializes, and says with every request what it speaks and calls", async () => {
    const server = await startMcp((message, _received, res) => (
      sendJson(res, reply(message, message.method === "tools/list" ? { resultType: "complete", tools: [ECHO_TOOL] } : { resultType: "complete", ...text("hi") }))
    ))
    const client = upstream()
    expect(await client.listTools(stateless(server), null)).toHaveLength(1)
    expect(await client.callTool(stateless(server), { ...ECHO, name: "söme tool" }, options())).toEqual(text("hi"))
    expect(messages(server).map(({ method }) => method)).toEqual(["tools/list", "tools/call"])
    expect(server.received[0].headers).toMatchObject({
      "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", "accept-language": "en-US", authorization: `Bearer ${TOKEN}`,
    })
    expect(server.received[0].headers["mcp-name"]).toBeUndefined()
    expect(server.received[1].headers).toMatchObject({
      "mcp-method": "tools/call", "mcp-name": `=?base64?${Buffer.from("söme tool").toString("base64")}?=`,
    })
    expect(messages(server)[0].params).toEqual({ _meta: META })
    expect(messages(server)[1].params).toEqual({ name: "söme tool", arguments: ECHO.arguments, _meta: META })
  })

  it("asks for what an input_required answer wants, and retries with the same arguments, the state and the answer", async () => {
    const server = await startMcp((message, _received, res) => (
      sendJson(res, message.params.inputResponses ? reply(message, { resultType: "complete", ...text("sent"), _meta: { "google.com/error": {} } }) : needsApproval(message))
    ))
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } }))
    expect(await upstream().callTool(stateless(server), ECHO, options({ onInput }))).toEqual(text("sent"))
    expect(onInput.mock.calls).toEqual([[{ mode: "form", message: "**Send**", requestedSchema: FORM.params.requestedSchema }]])
    const [first, second] = messages(server)
    expect(first.params).toEqual({ ...ECHO, _meta: META })
    expect(second.params).toEqual({
      ...ECHO,
      requestState: `{"round":1}`,
      inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
      _meta: META,
    })
    expect(JSON.stringify(second.params.arguments)).toBe(JSON.stringify(first.params.arguments))
    expect(second.id).not.toBe(first.id)
    expect(server.received[1].headers["mcp-name"]).toBe("echo")
  })

  it("sends a decline on, without content", async () => {
    const server = await startMcp((message, _received, res) => (
      sendJson(res, message.params.inputResponses ? reply(message, { resultType: "complete", ...text("Action canceled."), isError: true }) : needsApproval(message))
    ))
    const onInput = async (): Promise<UpstreamAnswer> => ({ action: "cancel" })
    expect(await upstream().callTool(stateless(server), ECHO, options({ onInput }))).toEqual({ ...text("Action canceled."), isError: true })
    expect(messages(server)[1].params.inputResponses).toEqual({ approval_choice: { action: "cancel" } })
  })

  it("asks a person three times at most, then declines, then gives up", async () => {
    const server = await startMcp((message, _received, res) => sendJson(res, needsApproval(message, messages(server).length)))
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } }))
    await expect(upstream().callTool(stateless(server), ECHO, options({ onInput }))).rejects.toMatchObject({ code: "UPSTREAM" })
    expect(onInput).toHaveBeenCalledTimes(3)
    const sent = messages(server)
    expect(sent).toHaveLength(5)
    expect(sent[3].params).toMatchObject({ requestState: `{"round":3}`, inputResponses: { approval_choice: { action: "accept" } } })
    expect(sent[4].params).toMatchObject({ requestState: `{"round":4}`, inputResponses: { approval_choice: { action: "decline" } } })
  })

  it("retries at once when only a state comes back, and leaves out a state that does not", async () => {
    const server = await startMcp((message, _received, res) => {
      const round = messages(server).length
      if (round === 1) return sendJson(res, reply(message, { resultType: "input_required", requestState: "s1" }))
      if (round === 2) return sendJson(res, reply(message, { resultType: "input_required", inputRequests: { a: FORM } }))
      sendJson(res, reply(message, text("ok")))
    })
    const onInput = async (): Promise<UpstreamAnswer> => ({ action: "accept", content: {} })
    expect(await upstream().callTool(stateless(server), ECHO, options({ onInput }))).toEqual(text("ok"))
    expect(messages(server)[1].params).toEqual({ ...ECHO, requestState: "s1", _meta: META })
    expect(messages(server)[2].params).toEqual({ ...ECHO, inputResponses: { a: { action: "accept", content: {} } }, _meta: META })
  })

  it("understands input_required from a service with sessions too", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      sendJson(res, message.params.inputResponses ? reply(message, text("ok")) : needsApproval(message))
    })
    const onInput = async (): Promise<UpstreamAnswer> => ({ action: "accept", content: {} })
    expect(await upstream().callTool(target(server), ECHO, options({ onInput }))).toEqual(text("ok"))
  })

  it("is what a service that refuses initialize is asked with", async () => {
    const server = await startMcp((message, received, res) => {
      if (received.headers["mcp-method"] === undefined) return sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32020, message: "Header mismatch" } }, 400)
      sendJson(res, reply(message, { resultType: "complete", ...text("modern") }))
    })
    const client = upstream()
    expect(await client.callTool(target(server), ECHO, options())).toEqual(text("modern"))
    expect(await client.callTool(target(server), ECHO, options())).toEqual(text("modern"))
    expect(messages(server).map(({ method }) => method)).toEqual(["initialize", "tools/call", "tools/call"])
  })

  it("explains Google's 403s", async () => {
    let body: unknown = { error: { code: 403, message: `no ${TOKEN}`, details: [{ reason: "SERVICE_DISABLED" }] } }
    const server = await startMcp((_message, _received, res) => sendJson(res, body, 403))
    const failure = () => upstream().callTool(stateless(server), ECHO, options()).catch((error: unknown) => (error as VaultError).message)
    expect(await failure()).toContain("not turned on in the Google Cloud project")
    body = { result: { tools: [ECHO_TOOL] } }
    expect(await failure()).toContain("not turned on in the Google Cloud project")
    body = { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }
    expect(await failure()).toContain("Connect again")
    body = {}
    expect(await failure()).toBe("Acme does not allow this for the account it is connected to.")
  })

  it("asks again after a page a 2025-11-25 service wanted visited", async () => {
    const server = await startMcp((message, _received, res) => {
      if (message.method !== "tools/call") return answerMcp(message, res)
      if (messages(server).filter(({ method }) => method === "tools/call").length > 1) return sendJson(res, reply(message, text("ok")))
      sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32042, message: "Visit first", data: { elicitations: [{ mode: "url", elicitationId: "e1", url: "https://example.com/x", message: "Open" }] } } })
    })
    const onInput = vi.fn(async (): Promise<UpstreamAnswer> => ({ action: "accept" }))
    expect(await upstream().callTool(target(server), ECHO, options({ onInput }))).toEqual(text("ok"))
    expect(onInput).toHaveBeenCalledWith({ mode: "url", message: "Open", url: "https://example.com/x" })
  })

  it("reaches a public address through the fetch it was given", async () => {
    const server = await startServer((received, res) => sendJson(res, reply(JSON.parse(received.body) as RpcMessage, { tools: [] })))
    const client = upstream({}, fetchThrough(server))
    await client.listTools({ ...target(server), url: new URL("https://gmailmcp.googleapis.com/mcp/v1"), stateless: true }, null)
    expect(server.received[0].path).toBe("/gmailmcp.googleapis.com/mcp/v1")
  })
})
