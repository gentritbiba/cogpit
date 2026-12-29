import { constants, createGzip, gzip } from "node:zlib"
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http"
import type { NextFn } from "./http"

/** Bodies smaller than this aren't worth the gzip overhead. */
const MIN_COMPRESS_BYTES = 1024
const COMPRESSIBLE_TYPES = /^(?:application\/json|text\/)/i

function acceptsGzip(req: IncomingMessage): boolean {
  const header = req.headers["accept-encoding"]
  if (typeof header !== "string") return false
  return header.split(",").some((entry) => {
    const [name, ...params] = entry.trim().split(";")
    if (name.trim().toLowerCase() !== "gzip") return false
    const quality = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
    return quality === undefined || Number.parseFloat(quality.slice(2)) > 0
  })
}

function shouldCompress(res: ServerResponse, body: Buffer): boolean {
  if (res.headersSent) return false
  if (res.statusCode === 204 || res.statusCode === 304) return false
  if (res.getHeader("Content-Encoding")) return false
  if (body.byteLength < MIN_COMPRESS_BYTES) return false
  const type = res.getHeader("Content-Type")
  return typeof type === "string" && COMPRESSIBLE_TYPES.test(type)
}

function isEventStream(headers: unknown): headers is OutgoingHttpHeaders {
  return typeof headers === "object" && headers !== null
    && String((headers as OutgoingHttpHeaders)["Content-Type"]).startsWith("text/event-stream")
}

/** Compresses what an event stream writes from here on, sending each write out whole. */
function compressEventStream(res: ServerResponse): void {
  const write = res.write.bind(res) as (chunk: Buffer) => boolean
  const end = res.end.bind(res) as () => void
  const encoder = createGzip({ flush: constants.Z_SYNC_FLUSH })
  let ended = false

  res.setHeader("Content-Encoding", "gzip")
  res.setHeader("Vary", "Accept-Encoding")
  // A proxy that re-encoded the stream would hold events back to do it.
  res.setHeader("Cache-Control", "no-cache, no-transform")

  // A slow reader holds the encoder back, and the encoder whoever writes to it.
  encoder.on("data", (chunk: Buffer) => { if (!write(chunk)) encoder.pause() })
  let passingOn = false
  res.on("drain", () => { if (!passingOn) encoder.resume() })
  encoder.on("drain", () => {
    passingOn = true
    res.emit("drain")
    passingOn = false
  })
  Object.defineProperty(res, "writableNeedDrain", { get: () => encoder.writableNeedDrain })
  encoder.on("end", () => end())
  encoder.on("error", () => res.destroy())
  res.once("close", () => {
    ended = true
    encoder.destroy()
  })

  res.write = ((...args: Parameters<typeof encoder.write>) => {
    return !ended && encoder.write(...args)
  }) as typeof res.write
  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    if (ended) return res
    ended = true
    const done = [chunk, encoding, callback].find((arg) => typeof arg === "function") as (() => void) | undefined
    if (done) res.once("finish", done)
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) encoder.write(chunk)
    encoder.end()
    return res
  }) as typeof res.end
}

/**
 * Gzip JSON/text API responses and event streams when the client advertises
 * gzip support. Remote access (Cloudflare tunnel, LAN) pays for every response
 * byte on the origin uplink, so megabyte-class session payloads must not
 * leave the server uncompressed.
 *
 * An event stream announces itself in `writeHead` and is compressed event by
 * event. Any other response that calls res.write before res.end is streaming
 * and passes through untouched and unbuffered.
 */
export function compressionMiddleware(
  req: IncomingMessage,
  res: ServerResponse,
  next: NextFn,
): void {
  if (req.method === "HEAD" || !acceptsGzip(req)) {
    next()
    return
  }

  const originalWrite = res.write.bind(res)
  const originalEnd = res.end.bind(res)
  const originalWriteHead = res.writeHead.bind(res)
  let streaming = false

  res.writeHead = ((status: number, ...rest: unknown[]) => {
    const headers = rest.at(-1)
    if (status === 200 && isEventStream(headers)) {
      compressEventStream(res)
      const { "Cache-Control": _replaced, ...kept } = headers
      return originalWriteHead(status, kept)
    }
    return originalWriteHead(status, ...rest as [])
  }) as typeof res.writeHead

  res.write = ((...args: Parameters<typeof originalWrite>) => {
    streaming = true
    return originalWrite(...args)
  }) as typeof res.write

  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    const done =
      typeof encoding === "function" ? (encoding as () => void)
      : typeof callback === "function" ? (callback as () => void)
      : undefined
    const body =
      typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8")
        : Buffer.isBuffer(chunk) ? chunk
        : null

    if (streaming || body === null || !shouldCompress(res, body)) {
      return originalEnd(chunk as never, encoding as never, callback as never)
    }

    gzip(body, (error, compressed) => {
      if (error || res.headersSent) {
        originalEnd(body, done)
        return
      }
      res.setHeader("Content-Encoding", "gzip")
      res.setHeader("Vary", "Accept-Encoding")
      res.setHeader("Content-Length", String(compressed.byteLength))
      originalEnd(compressed, done)
    })
    return res
  }) as typeof res.end

  next()
}
