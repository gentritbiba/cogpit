import { request as httpRequest, type IncomingHttpHeaders } from "node:http"

import { whenCoreReady } from "../core"
import { CORE_SECRET_HEADER } from "../core/protocol"

export interface CoreAnswer {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

const CORE_TIMEOUT_MS = 30_000
let timeoutMs = CORE_TIMEOUT_MS

/** The core took the request but did not answer in time; it may still be carrying it out. */
export class CoreTimeoutError extends Error {
  constructor() {
    super("Cogpit core did not answer in time")
    this.name = "CoreTimeoutError"
  }
}

/**
 * One buffered request to the core's `/v1/screen` routes, for calls the server
 * makes itself: the status it merges with its own state, input it reads first,
 * and the `cogpit-session screen` commands. A JSON `body` is sent as JSON.
 */
export async function screenCoreRequest(method: string, path: string, body?: unknown): Promise<CoreAnswer> {
  const endpoint = await whenCoreReady()
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port: endpoint.port,
      method,
      path: `/v1/screen${path}`,
      timeout: timeoutMs,
      headers: {
        [CORE_SECRET_HEADER]: endpoint.secret,
        ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
      },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.once("error", reject)
      response.once("end", () => resolve({ status: response.statusCode ?? 502, headers: response.headers, body: Buffer.concat(chunks) }))
    })
    request.once("timeout", () => request.destroy(new CoreTimeoutError()))
    request.once("error", reject)
    request.end(payload ?? undefined)
  })
}

/**
 * Tell the core to let go of what the mode no longer allows: `input` cancels
 * running and queued input, `all` also ends every capture. Not waited for, and
 * a failure changes nothing: the mode is already in effect on the server.
 */
export function releaseScreenCore(scope: "all" | "input"): void {
  screenCoreRequest("POST", "/release", { scope }).catch(() => undefined)
}

export function __setScreenCoreTimeoutForTest(ms = CORE_TIMEOUT_MS): void {
  timeoutMs = ms
}
