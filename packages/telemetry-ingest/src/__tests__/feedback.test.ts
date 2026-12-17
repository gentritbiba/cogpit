// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest"
import worker from "../index"

function fixture() {
  const put = vi.fn().mockResolvedValue({})
  const limit = vi.fn().mockResolvedValue({ success: true })
  const fetchMock = vi.fn().mockResolvedValue(new Response())
  vi.stubGlobal("fetch", fetchMock)
  const env = {
    ARCHIVE: { put }, POSTHOG_HOST: "https://unused.invalid", POSTHOG_API_KEY: "unused",
    FEEDBACK_LIMIT: { limit }, FEEDBACK_WEBHOOK_URL: "https://notify.invalid/secret",
  }
  const pending: Promise<unknown>[] = []
  const send = (body: unknown) => worker.fetch(Object.assign(new Request("https://example.org/v1/feedback", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" },
  }), { cf: { country: "US", region: "Texas" } }), env, { waitUntil: p => pending.push(p) })
  return { send, put, limit, fetchMock, pending, env }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it("stores a message without alerting when no HTTPS webhook is configured", async () => {
  const { env, send, put, fetchMock, pending } = fixture()
  env.FEEDBACK_WEBHOOK_URL = "http://notify.invalid/plain"
  expect((await send({ message: "hello" })).status).toBe(201)
  expect(put).toHaveBeenCalledTimes(1)
  expect(pending).toHaveLength(0)
  expect(fetchMock).not.toHaveBeenCalled()
})

it("retries the alert without storing another copy or failing the sender", async () => {
  vi.useFakeTimers()
  const { send, put, fetchMock, pending } = fixture()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect((await send({ message: "hello" })).status).toBe(201)
  await vi.advanceTimersByTimeAsync(1000)
  await Promise.all(pending)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(put).toHaveBeenCalledTimes(1)
})

it("archives before acknowledging and sends only an object key to the webhook", async () => {
  const { send, put, fetchMock, pending } = fixture()
  const message = { message: "hello", email: "a@example.org", system: "Cogpit 4.0 · windows 11.0 x64" }
  expect((await send(message)).status).toBe(201)
  await Promise.all(pending)
  const [key, stored] = put.mock.calls[0]
  expect(key).toMatch(/^feedback\/\d{4}-\d\d-\d\d\/[a-f0-9-]{36}\.json$/)
  expect(JSON.parse(stored)).toEqual({ ...message, country: "US", receivedAt: expect.any(String) })
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://notify.invalid/secret", expect.objectContaining({
    redirect: "manual", body: JSON.stringify({ text: `New Cogpit message in R2: ${key}` }),
  }))
})

it("rejects extra fields, invalid inputs and oversized UTF-8 bodies", async () => {
  const { send, put } = fixture()
  for (const body of [{ message: " " }, { message: "a", email: "no" }, { message: "a", logs: "x" }, { message: "a".repeat(4001) }]) {
    expect((await send(body)).status).toBe(400)
  }
  expect((await send({ message: "文".repeat(6000) })).status).toBe(413)
  expect(put).not.toHaveBeenCalled()
})

it("limits submissions without IP keys and fails closed on storage errors", async () => {
  const { send, limit, put, fetchMock } = fixture()
  limit.mockResolvedValueOnce({ success: false })
  expect((await send({ message: "a" })).status).toBe(429)
  expect(limit).toHaveBeenCalledWith({ key: "feedback" })
  expect(put).not.toHaveBeenCalled()
  put.mockRejectedValueOnce(new Error())
  expect((await send({ message: "a" })).status).toBe(503)
  expect(fetchMock).not.toHaveBeenCalled()
})
