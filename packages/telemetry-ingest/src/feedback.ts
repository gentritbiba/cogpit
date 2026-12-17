import type { RequestGeo } from "./ingest"
import { json, readBody, type Env, type WaitUntil } from "./http"
import { MAX_FEEDBACK_BYTES, parseFeedback } from "./feedbackContract"

async function notify(url: string, key: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 1000))
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(4000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `New Cogpit message in R2: ${key}` }),
      })
      if (response.ok) return
    } catch {
      // Never log the webhook URL or its response.
    }
  }
  console.error("Feedback notification failed", key)
}

export async function receiveFeedback(request: Request, env: Env, context: WaitUntil) {
  const { ARCHIVE, FEEDBACK_WEBHOOK_URL, FEEDBACK_LIMIT } = env
  if (!ARCHIVE || !FEEDBACK_LIMIT) {
    return json(503, { error: "Feedback unavailable" })
  }
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return json(415, { error: "Use JSON" })
  const body = await readBody(request, MAX_FEEDBACK_BYTES)
  if (body instanceof Response) return body
  const feedback = parseFeedback(body)
  if (!feedback) return json(400, { error: "Invalid feedback" })
  const receivedAt = new Date().toISOString()
  const key = `feedback/${receivedAt.slice(0, 10)}/${crypto.randomUUID()}.json`
  const code = (request as Request & { cf?: RequestGeo }).cf?.country
  const country = code && /^[A-Z]{2}$/.test(code) ? code : undefined
  try {
    if (!(await FEEDBACK_LIMIT.limit({ key: "feedback" })).success) return json(429, { error: "Try later" })
    await ARCHIVE.put(key, JSON.stringify({ ...feedback, receivedAt, country }), {
      httpMetadata: { contentType: "application/json" },
    })
  } catch {
    return json(503, { error: "Could not store feedback" })
  }
  if (FEEDBACK_WEBHOOK_URL?.startsWith("https://")) context.waitUntil(notify(FEEDBACK_WEBHOOK_URL, key))
  return json(201, { accepted: true })
}
