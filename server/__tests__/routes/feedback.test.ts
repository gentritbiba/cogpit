// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { EXPECTED_ACCOUNT_HEADER } from "../../../shared/contracts/identity"
import { setRequestPrincipal } from "../../requestPrincipal"
import { collectRoutes, createMockReqRes, getRouteHandler } from "../http-fixtures"
import { registerFeedbackRoutes } from "../../routes/feedback"

let routes: ReturnType<typeof collectRoutes>
beforeEach(() => { routes = collectRoutes(registerFeedbackRoutes) })
const usage = vi.hoisted(() => ({ usageDataEnabled: vi.fn(() => false), recordTelemetry: vi.fn() }))
vi.mock("../../telemetry", () => usage)

async function call(body?: unknown, suffix = "", account?: { expected: string; signedIn?: string }) {
  const { req, res, next, sendBody } = createMockReqRes(body ? "POST" : "GET", "/", {
    headers: { "content-type": "application/json", authorization: "private" }, body: JSON.stringify(body),
  })
  if (account) req.headers[EXPECTED_ACCOUNT_HEADER] = account.expected
  if (account?.signedIn) {
    setRequestPrincipal(req, { userId: account.signedIn, username: "user", role: "member" })
  }
  getRouteHandler(routes, "/api/feedback" + suffix)(req, res, next)
  sendBody()
  await vi.waitFor(() => expect(res.writableEnded).toBe(true))
  return { status: res._getStatus(), body: JSON.parse(res._getData()) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it("sends only reviewed fields with usage off", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
  vi.stubGlobal("fetch", send)
  const { body } = await call()
  expect(body).toMatchObject({ usageData: false, system: expect.stringMatching(/^Cogpit /) })
  expect(send).not.toHaveBeenCalled()
  for (const data of [{ message: "Hello" }, { message: "Hi", email: "me@example.org", system: body.system }]) {
    expect((await call(data)).status).toBe(201)
    expect(send).toHaveBeenLastCalledWith("https://telemetry.cogpit.dev/v1/feedback", expect.objectContaining({
      body: JSON.stringify(data), headers: { "content-type": "application/json" }, redirect: "error",
    }))
  }
  expect(usage.recordTelemetry).not.toHaveBeenCalled()
})

it("refuses a pinned form after another tab switches accounts, before forwarding", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
  vi.stubGlobal("fetch", send)
  const original = { expected: "alice", signedIn: "alice" }
  const switched = { ...original, signedIn: "bob" }
  const draft = { message: "Private", email: "alice@example.org" }
  expect((await call(undefined, "", original)).status).toBe(200)
  expect((await call(draft, "", switched)).status).toBe(409)
  expect((await call(draft, "", { expected: "alice" })).status).toBe(409)
  expect((await call(undefined, "", switched)).status).toBe(409)
  expect(send).not.toHaveBeenCalled()
  expect((await call(draft, "", original)).status).toBe(201)
  expect(send).toHaveBeenCalledOnce()
})

it("refuses a choice pinned to another account before checking usage consent", async () => {
  const switched = { expected: "alice", signedIn: "bob" }
  expect((await call({ choice: "trial_demo" }, "/choice", switched)).status).toBe(409)
  expect(usage.usageDataEnabled).not.toHaveBeenCalled()
  expect(usage.recordTelemetry).not.toHaveBeenCalled()
})

it("rejects extra data and propagates failures without echoing or retrying", async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue(new Response("private", { status: 429 }))
  vi.stubGlobal("fetch", send)
  expect((await call({ message: "Hi", session: "private" })).status).toBe(400)
  expect((await call({ message: "Hi", system: "other" })).status).toBe(400)
  expect((await call({ message: "x".repeat(17000) })).status).toBe(413)
  expect(await call({ message: "Hello" })).toEqual({ status: 502, body: { error: "Delivery unconfirmed" } })
  expect((await call({ message: "Hello" })).status).toBe(429)
  expect((await call({ message: "Hello" })).status).toBe(429)
  expect(send).toHaveBeenCalledTimes(2)
})

it("keeps simultaneous messages out of the upstream queue", async () => {
  let release!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { release = resolve })
  const send = vi.fn(() => pending)
  vi.stubGlobal("fetch", send)
  const first = call({ message: "first" })
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const rest = await Promise.all(Array.from({ length: 11 }, () => call({ message: "more" })))
  expect(rest.every(response => response.status === 429)).toBe(true)
  expect(send).toHaveBeenCalledOnce()
  release(new Response(null, { status: 201 }))
  expect((await first).status).toBe(201)
})

it("bounds submissions per server over a rolling minute", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
  vi.stubGlobal("fetch", send)
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  for (let i = 0; i < 3; i++) expect((await call({ message: "ok" })).status).toBe(201)
  expect((await call({ message: "extra" })).status).toBe(429)
  expect(send).toHaveBeenCalledTimes(3)
  clock.mockReturnValue(now + 60_000)
  expect((await call({ message: "ok" })).status).toBe(201)
})

it("accepts fixed choices only and honors opt-out", async () => {
  const answer = { choice: "trial_demo" }
  expect((await call(answer, "/choice")).body.recorded).toBe(false)
  expect((await call({ choice: "other" }, "/choice")).status).toBe(400)
  expect((await call({ ...answer, extra: true }, "/choice")).status).toBe(400)
  expect(usage.recordTelemetry).not.toHaveBeenCalled()
  usage.usageDataEnabled.mockReturnValueOnce(true)
  expect((await call(answer, "/choice")).body.recorded).toBe(true)
  expect(usage.recordTelemetry).toHaveBeenCalledWith("feedback.choice", answer)
})
