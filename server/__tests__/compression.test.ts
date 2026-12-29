// @vitest-environment node
import { describe, it, expect, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { createGunzip, gunzipSync } from "node:zlib"
import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { compressionMiddleware } from "../compression"
import { drained } from "../lib/drained"

interface MockRes extends ServerResponse {
  _headers: Map<string, string | number>
  _ended: Promise<{ body: Buffer | null }>
  _writes: unknown[]
}

function createRes(): MockRes {
  const headers = new Map<string, string | number>()
  const writes: unknown[] = []
  let resolveEnd: (v: { body: Buffer | null }) => void
  const ended = new Promise<{ body: Buffer | null }>((resolve) => {
    resolveEnd = resolve
  })
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, value: string | number) {
      headers.set(name.toLowerCase(), value)
      return res
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    removeHeader(name: string) {
      headers.delete(name.toLowerCase())
    },
    writeHead: () => res,
    write(chunk: unknown) {
      writes.push(chunk)
      return true
    },
    end(chunk?: unknown, encoding?: unknown, callback?: unknown) {
      res.headersSent = true
      const body =
        typeof chunk === "string" ? Buffer.from(chunk)
        : Buffer.isBuffer(chunk) ? chunk
        : null
      resolveEnd({ body })
      if (typeof encoding === "function") (encoding as () => void)()
      else if (typeof callback === "function") (callback as () => void)()
      return res
    },
    _headers: headers,
    _ended: ended,
    _writes: writes,
  }
  return res as unknown as MockRes
}

function runMiddleware(
  res: MockRes,
  reqHeaders: Record<string, string> = { "accept-encoding": "gzip, deflate, br" },
  method = "GET",
): boolean {
  let nextCalled = false
  compressionMiddleware(
    { method, headers: reqHeaders, url: "/api/test" } as unknown as IncomingMessage,
    res,
    () => {
      nextCalled = true
    },
  )
  return nextCalled
}

const LARGE_JSON = JSON.stringify({ data: "x".repeat(4096) })
const SMALL_JSON = JSON.stringify({ ok: true })

describe("compressionMiddleware", () => {
  it("gzips large JSON responses when the client accepts gzip", async () => {
    const res = createRes()
    expect(runMiddleware(res)).toBe(true)

    res.setHeader("Content-Type", "application/json")
    res.end(LARGE_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBe("gzip")
    expect(res._headers.get("vary")).toBe("Accept-Encoding")
    expect(body).not.toBeNull()
    expect(body!.byteLength).toBeLessThan(Buffer.byteLength(LARGE_JSON))
    expect(Number(res._headers.get("content-length"))).toBe(body!.byteLength)
    expect(gunzipSync(body!).toString()).toBe(LARGE_JSON)
  })

  it("gzips large Buffer bodies", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "text/plain")
    res.end(Buffer.from(LARGE_JSON))

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBe("gzip")
    expect(gunzipSync(body!).toString()).toBe(LARGE_JSON)
  })

  it("leaves small responses uncompressed", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "application/json")
    res.end(SMALL_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body!.toString()).toBe(SMALL_JSON)
  })

  it("does nothing when the client does not accept gzip", async () => {
    const res = createRes()
    expect(runMiddleware(res, {})).toBe(true)

    res.setHeader("Content-Type", "application/json")
    res.end(LARGE_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body!.toString()).toBe(LARGE_JSON)
  })

  it("respects gzip;q=0 as a refusal", async () => {
    const res = createRes()
    runMiddleware(res, { "accept-encoding": "gzip;q=0, identity" })

    res.setHeader("Content-Type", "application/json")
    res.end(LARGE_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body!.toString()).toBe(LARGE_JSON)
  })

  it("bypasses other streaming responses that used res.write", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "text/plain")
    res.write("data: hello\n\n")
    res.end()

    const { body } = await res._ended
    expect(res._writes).toEqual(["data: hello\n\n"])
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body).toBeNull()
  })

  it("skips non-compressible content types", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "application/octet-stream")
    res.end(Buffer.from(LARGE_JSON))

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body!.toString()).toBe(LARGE_JSON)
  })

  it("skips responses that already have a Content-Encoding", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "application/json")
    res.setHeader("Content-Encoding", "br")
    res.end(LARGE_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBe("br")
    expect(body!.toString()).toBe(LARGE_JSON)
  })

  it("invokes the end callback after compressed send", async () => {
    const res = createRes()
    runMiddleware(res)

    res.setHeader("Content-Type", "application/json")
    let called = false
    res.end(LARGE_JSON, () => {
      called = true
    })

    await res._ended
    expect(called).toBe(true)
  })

  it("skips HEAD requests entirely", async () => {
    const res = createRes()
    expect(runMiddleware(res, { "accept-encoding": "gzip" }, "HEAD")).toBe(true)

    res.setHeader("Content-Type", "application/json")
    res.end(LARGE_JSON)

    const { body } = await res._ended
    expect(res._headers.get("content-encoding")).toBeUndefined()
    expect(body!.toString()).toBe(LARGE_JSON)
  })
})

describe("compressionMiddleware with event streams", () => {
  type Handler = (req: IncomingMessage, res: ServerResponse) => void
  const HEADERS = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }

  /** Serves `handler` behind the middleware and hands over the raw response. */
  async function open(handler: Handler, encoding = "gzip"): Promise<{ response: IncomingMessage; close: () => void }> {
    const server = createServer((req, res) => compressionMiddleware(req, res, () => handler(req, res)))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ port: (server.address() as AddressInfo).port, headers: { "accept-encoding": encoding } }, resolve).on("error", reject)
    })
    return { response, close: () => { response.destroy(); server.close() } }
  }

  const nextText = (stream: NodeJS.ReadableStream) =>
    new Promise<string>((resolve) => stream.once("data", (chunk: Buffer) => resolve(chunk.toString())))

  it("sends each event whole, without waiting for the next", async () => {
    let send!: (event: string) => void
    const { response, close } = await open((_req, res) => {
      res.writeHead(200, HEADERS)
      send = (event) => res.write(event)
      send("data: one\n\n")
    })
    expect(response.headers).toMatchObject({
      "content-encoding": "gzip",
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      vary: "Accept-Encoding",
    })
    const events = response.pipe(createGunzip())
    expect(await nextText(events)).toBe("data: one\n\n")
    send("data: two\n\n")
    expect(await nextText(events)).toBe("data: two\n\n")
    close()
  })

  it("makes repetitive token events several times smaller", async () => {
    const events = Array.from({ length: 200 }, (_, i) => `data: {"type":"stream_delta","events":[{"messageId":"msg_01ABCDEF","blockIndex":1,"delta":"word ${i}"}]}\n\n`)
    const { response, close } = await open((_req, res) => {
      res.writeHead(200, HEADERS)
      for (const event of events) res.write(event)
      res.end()
    })
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk as Buffer)
    const wire = Buffer.concat(chunks)
    expect(gunzipSync(wire).toString()).toBe(events.join(""))
    expect(wire.length * 4).toBeLessThan(events.join("").length)
    close()
  })

  it("delivers the frame a stream ends with, and drops writes after it", async () => {
    const { response, close } = await open((_req, res) => {
      res.writeHead(200, HEADERS)
      res.end("event: access\ndata: {}\n\n")
      res.write("data: late\n\n")
      res.end()
    })
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk as Buffer)
    expect(gunzipSync(Buffer.concat(chunks)).toString()).toBe("event: access\ndata: {}\n\n")
    close()
  })

  it("survives a client that leaves while the server still writes", async () => {
    let gone!: () => void
    const left = new Promise<void>((resolve) => { gone = resolve })
    let stream!: ServerResponse
    const { response, close } = await open((_req, res) => {
      stream = res
      res.once("close", gone)
      res.writeHead(200, HEADERS)
      res.write("data: one\n\n")
    })
    response.destroy()
    await left
    expect(() => stream.write("data: two\n\n")).not.toThrow()
    close()
  })

  it.each(["gzip", "identity"])("holds the writer back while a %s reader takes nothing, then lets it finish", async (encoding) => {
    const chunk = randomBytes(192 * 1024).toString("base64")
    const total = 80
    let written = 0
    const { response, close } = await open(async (_req, res) => {
      res.writeHead(200, HEADERS)
      for (; written < total; written += 1) if (!res.write(chunk)) await drained(res)
      res.end()
    }, encoding)
    response.pause()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(written).toBeLessThan(total / 2)

    let received = 0
    const events = encoding === "gzip" ? response.pipe(createGunzip()) : response
    for await (const part of events) received += (part as Buffer).length
    expect(received).toBe(total * chunk.length)
    close()
  })

  it("holds little back for a stalled reader even of a stream that compresses well", async () => {
    let held = 0
    let written = 0
    const { response, close } = await open(async (_req, res) => {
      res.writeHead(200, HEADERS)
      const chunk = `data: ${"the same words again ".repeat(12_500)}\n\n`
      while (!res.destroyed && written < 20_000) {
        written += 1
        if (!res.write(chunk)) await drained(res)
        held = Math.max(held, res.writableLength)
      }
    })
    response.pause()
    await vi.waitFor(async () => {
      const before = written
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(written).toBe(before)
    }, { timeout: 15_000, interval: 0 })
    expect(written).toBeLessThan(20_000)
    expect(held).toBeLessThan(200_000)
    close()
  }, 20_000)

  it("lets go of a writer whose reader leaves", async () => {
    let finished!: () => void
    const done = new Promise<void>((resolve) => { finished = resolve })
    const { response, close } = await open(async (_req, res) => {
      res.writeHead(200, HEADERS)
      const chunk = randomBytes(192 * 1024).toString("base64")
      while (!res.destroyed) if (!res.write(chunk)) await drained(res)
      finished()
    })
    response.pause()
    setTimeout(() => response.destroy(), 50)
    await done
    close()
  })

  it("leaves the stream plain for a client that does not accept gzip", async () => {
    const { response, close } = await open((_req, res) => {
      res.writeHead(200, HEADERS)
      res.write("data: one\n\n")
    }, "identity")
    expect(response.headers["content-encoding"]).toBeUndefined()
    expect(await nextText(response)).toBe("data: one\n\n")
    close()
  })
})
