/** The one R2 call used, so the Worker needs no Cloudflare type package to build. */
interface ArchiveBucket {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>
}

export interface Env {
  FEEDBACK_WEBHOOK_URL?: string
  FEEDBACK_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> }
  /**
   * PostHog project API key (a write-only key), set with `wrangler secret put POSTHOG_API_KEY`.
   * Until it is set, accepted batches are only archived.
   */
  POSTHOG_API_KEY?: string
  /** PostHog ingestion host, such as `https://us.i.posthog.com`. */
  POSTHOG_HOST: string
  /** Optional R2 bucket keeping a raw copy of every accepted batch. */
  ARCHIVE?: ArchiveBucket
}

export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export async function readBody(request: Request, limit: number): Promise<unknown | Response> {
  const tooLarge = () => json(413, { error: "Body too large" })
  if (Number(request.headers.get("content-length")) > limit) return tooLarge()
  const reader = request.body?.getReader()
  if (!reader) return json(400, { error: "Missing body" })
  let size = 0
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      return tooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  try {
    return JSON.parse(text)
  } catch {
    return json(400, { error: "Invalid JSON" })
  }
}
