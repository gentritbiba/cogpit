import { request as httpRequest, type IncomingHttpHeaders } from "node:http"

import { whenCoreReady, type CoreEndpoint } from "../core"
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

/** Releases not yet answered; work for the core waits behind them, so a late one never ends newer work. */
let releases: Promise<void> = Promise.resolve()
let releasing = 0

/** Whether a release is still on its way to the core, or not yet answered. */
export function screenReleasePending(): boolean {
  return releasing > 0
}

/** Once no release is outstanding, including any asked for while waiting. */
async function screenReleasesSettled(): Promise<void> {
  for (let settled: Promise<void> | null = null; settled !== releases;) {
    settled = releases
    await settled
  }
}

/**
 * The core to send new work to, once every release before it was answered.
 * Taken after that wait, since the core may have been replaced meanwhile, and
 * only once no release was asked for while it came up. Rejects when the core
 * does not run.
 */
export async function screenCoreTurn(): Promise<CoreEndpoint> {
  for (;;) {
    await screenReleasesSettled()
    const endpoint = await whenCoreReady()
    if (!screenReleasePending()) return endpoint
  }
}

/**
 * One buffered request to the core's `/v1/screen` routes, for calls the server
 * makes itself: the status it merges with its own state, input it reads first,
 * and the `cogpit-session screen` commands. A JSON `body` is sent as JSON.
 * A `path` given as a function is read just before the request goes out, once
 * the core is up and every release before it answered; it may throw to send
 * nothing, which is how a call is checked against the mode at that moment.
 */
export async function screenCoreRequest(method: string, path: string | (() => string), body?: unknown): Promise<CoreAnswer> {
  const endpoint = await screenCoreTurn()
  return send(endpoint, method, typeof path === "string" ? path : path(), body)
}

function send(endpoint: CoreEndpoint, method: string, path: string, body: unknown, timeout = timeoutMs): Promise<CoreAnswer> {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port: endpoint.port,
      method,
      path: `/v1/screen${path}`,
      timeout,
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
 * running and queued input, `all` also ends every capture. The mode change
 * does not wait for it, and a failure changes nothing: the mode is already in
 * effect on the server. Releases go out in order, and new work waits for them.
 * A release has no time limit: until the core answers, or its connection
 * ends, it may still act, so nothing newer goes ahead of it.
 */
export function releaseScreenCore(scope: "all" | "input"): void {
  const before = releases
  releasing++
  releases = (async () => {
    await before
    await send(await whenCoreReady(), "POST", "/release", { scope }, 0)
  })().catch(() => undefined).finally(() => {
    releasing--
  })
}

export function __setScreenCoreTimeoutForTest(ms = CORE_TIMEOUT_MS): void {
  timeoutMs = ms
}
