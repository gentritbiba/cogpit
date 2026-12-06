import type { LookupAddress } from "node:dns"
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP, type LookupFunction } from "node:net"
import { hostOf, isRedirect, namedUrl, portOf, redirectTarget, RequestError, untilAborted } from "./http"

/**
 * The short requests around a sign-in: metadata, registration and the token
 * endpoint. They go to addresses a service named, so each connects to the very
 * address that was found to be all right, not to whatever its name leads to a
 * moment later.
 */

const MAX_RESPONSE = 1024 * 1024
const MAX_ADDRESSES = 4

export interface Outgoing {
  method: "GET" | "POST"
  headers: Record<string, string>
  body?: string
  signal: AbortSignal
}

export interface Incoming {
  status: number
  headers: Headers
  body: AsyncIterable<Uint8Array>
}

/** Sends a request to exactly `address`, as the host of `url` in every other respect. Follows nothing. */
export type Connect = (url: URL, address: LookupAddress, outgoing: Outgoing) => Promise<Incoming>

/** Whether a connection can be made, with nothing sent on it. */
export type Accepts = (address: LookupAddress, port: number) => Promise<boolean>

function headersOf(response: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(response.headers)) {
    for (const each of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, each)
  }
  return headers
}

export const connectTo: Connect = (url, address, { method, headers, body, signal }) => new Promise((resolve, reject) => {
  const pinned: LookupFunction = (_hostname, { all }, callback) => {
    if (all) callback(null, [address])
    else callback(null, address.address, address.family)
  }
  const hostname = hostOf(url)
  const options: RequestOptions & { autoSelectFamily: boolean } = {
    protocol: url.protocol,
    hostname,
    port: url.port || undefined,
    path: url.pathname + url.search,
    method,
    agent: false,
    family: address.family,
    autoSelectFamily: false,
    lookup: pinned,
    headers: { ...headers, "accept-encoding": "identity", ...(body !== undefined && { "content-length": Buffer.byteLength(body) }) },
  }
  const request = url.protocol === "https:"
    ? httpsRequest({ ...options, rejectUnauthorized: true, ...(isIP(hostname) === 0 && { servername: hostname }) })
    : httpRequest(options)
  const stop = () => request.destroy()
  if (signal.aborted) stop()
  else signal.addEventListener("abort", stop, { once: true })
  request.once("response", (response) => {
    resolve({ status: response.statusCode ?? 0, headers: headersOf(response), body: response })
  })
  request.on("error", reject)
  request.end(body)
})

/**
 * The addresses to connect to for `url`, best first. Refuses a URL the
 * configured services led to that they may not name. Whoever asks connects to
 * one of these: the same name may lead elsewhere the next time it is asked for.
 */
export type Reach = (url: URL, configured: readonly URL[]) => Promise<LookupAddress[]>

export interface SmallRequest {
  method?: "GET" | "POST"
  headers?: Record<string, string>
  body?: string
  timeoutMs: number
  /** Redirects to follow, for a request that carries nothing secret. */
  redirects?: number
}

export interface SmallResponse {
  status: number
  headers: Headers
  text: string
}

/** A whole short answer within one deadline, from an address that `configured` services led to. */
export type SmallRequests = (url: URL, configured: readonly URL[], request: SmallRequest) => Promise<SmallResponse>

async function textOf(body: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = []
  let total = 0
  for await (const part of body) {
    total += part.byteLength
    if (total > MAX_RESPONSE) throw new RequestError("too-large")
    parts.push(part)
  }
  return Buffer.concat(parts).toString("utf-8")
}

export function createSmallRequests({ accepts, connect, reach }: { accepts: Accepts; connect: Connect; reach: Reach }): SmallRequests {
  /**
   * The first address something answers at. Found out before anything is sent:
   * a request that failed on its way may have arrived, so it is never sent again.
   */
  async function openAddress(addresses: readonly LookupAddress[], port: number): Promise<LookupAddress> {
    if (addresses.length > 1) {
      for (const address of addresses.slice(0, MAX_ADDRESSES)) if (await accepts(address, port)) return address
    }
    return addresses[0]
  }

  async function send(url: URL, configured: readonly URL[], request: SmallRequest, signal: AbortSignal): Promise<SmallResponse> {
    let at = url
    for (let left = request.redirects ?? 0; ; left -= 1) {
      const address = await openAddress(await reach(at, configured), portOf(at))
      // The deadline may have passed meanwhile, and whoever asked has been told it failed.
      signal.throwIfAborted()
      const { status, headers, body } = await connect(at, address, {
        method: request.method ?? "GET",
        headers: { "user-agent": "Cogpit", ...request.headers },
        body: request.body,
        signal,
      })
      if (!isRedirect(status)) return { status, headers, text: await textOf(body) }
      const next = left > 0 ? namedUrl(redirectTarget(headers, at), url) : null
      if (!next) throw new RequestError("redirect")
      at = next
    }
  }

  return async (url, configured, request) => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => controller.abort(new RequestError("timeout")), request.timeoutMs)
    try {
      return await untilAborted(send(url, configured, request, signal), signal)
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw error instanceof RequestError ? error : new RequestError("unreachable")
    } finally {
      clearTimeout(timer)
      // Ends what is still open, such as a redirect nobody reads.
      controller.abort()
    }
  }
}
