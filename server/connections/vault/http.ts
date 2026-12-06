import { VaultError } from "./types"

/** The rules every request of the vault keeps: where it may go, how long it may take and how much it may answer. */

export type Fetch = typeof globalThis.fetch

/** A request without a usable answer. Its message never holds what was sent or received. */
export class RequestError extends Error {
  constructor(readonly problem: "unreachable" | "busy" | "timeout" | "redirect" | "too-large" | "inside") {
    super(`The request failed (${problem})`)
    this.name = "RequestError"
  }
}

/** What went wrong, as a sentence about the service `name`. */
export function requestProblem(name: string, error: RequestError): VaultError {
  switch (error.problem) {
    case "unreachable": return new VaultError("UPSTREAM", `${name} could not be reached. Try again in a moment.`)
    case "busy": return new VaultError("UPSTREAM", `${name} is busy. Try again in a moment.`)
    case "timeout": return new VaultError("UPSTREAM", `${name} took too long to answer.`)
    case "redirect": return new VaultError("UPSTREAM", `${name} pointed to another address, and Cogpit does not follow it there.`)
    case "inside": return new VaultError("UPSTREAM", `${name} pointed inside this computer's own network, and Cogpit does not follow it there.`)
    case "too-large": return new VaultError("UPSTREAM", `${name} answered with more data than Cogpit accepts.`)
  }
}

/** A URL's host as a socket wants it: an IPv6 address without its brackets. */
export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "")
}

export function portOf(url: URL): number {
  return Number(url.port) || (url.protocol === "https:" ? 443 : 80)
}

export function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
}

/** An address requests may go to: https, or http on this computer. Null for any other. */
export function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !URL.canParse(raw)) return null
  const url = new URL(raw)
  if (url.username || url.password || url.hash) return null
  if (url.protocol === "https:") return url
  return url.protocol === "http:" && isLoopback(url) ? url : null
}

/**
 * An address another server named. Only one on this computer may name one on
 * this computer, or a remote server could point the vault at what listens here.
 */
export function namedUrl(raw: unknown, by: URL): URL | null {
  const url = safeUrl(raw)
  return url && (isLoopback(by) || !isLoopback(url)) ? url : null
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])
/** The redirects that keep the method and body. */
const FAITHFUL_REDIRECTS = new Set([307, 308])

export function isRedirect(status: number): boolean {
  return REDIRECTS.has(status)
}

export function isFaithfulRedirect(status: number): boolean {
  return FAITHFUL_REDIRECTS.has(status)
}

/** Where a redirect leads, resolved against the address that answered. */
export function redirectTarget(headers: Headers, from: URL): string | null {
  const location = headers.get("location")
  return location !== null && URL.canParse(location, from) ? new URL(location, from).href : null
}

/** Drop a response that is not going to be read. */
export function discard(response: Response): void {
  void response.body?.cancel().catch(() => {})
}

/** One fetch that follows nothing. Aborting `signal` fails with its reason. */
export async function fetchOnce(fetch: Fetch, url: URL, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  // Bun ends a silent response after five minutes unless told otherwise; every limit here is the vault's own.
  const options = { ...init, redirect: "manual" as const, timeout: false }
  try {
    return await fetch(url, options)
  } catch {
    throw init.signal.aborted ? init.signal.reason : new RequestError("unreachable")
  }
}

/** A response's bytes as they arrive, at most `maxBytes` of them. */
export async function* responseChunks(response: Response, maxBytes: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel, { once: true })
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw new RequestError("unreachable")
      })
      if (done) return
      total += value.byteLength
      if (total > maxBytes) throw new RequestError("too-large")
      yield value
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
    // A read that ended because of the abort must not pass for the end of the response.
    signal.throwIfAborted()
  }
}

export async function responseText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const parts: Uint8Array[] = []
  for await (const chunk of responseChunks(response, maxBytes, signal)) parts.push(chunk)
  return Buffer.concat(parts).toString("utf-8")
}

/** JSON.parse that answers null: the thrown message would quote the text, which may hold a secret. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Waits for `operation`, or fails with the reason `signal` is aborted for. */
export function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    if (signal.aborted) aborted()
    else signal.addEventListener("abort", aborted, { once: true })
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted))
  })
}
