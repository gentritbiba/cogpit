// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest"
import { collectRoutes, createMockReqRes, getRouteHandler } from "../http-fixtures"
import { registerFeedbackRoutes } from "../../routes/feedback"

const routes = collectRoutes(registerFeedbackRoutes)
const usage = vi.hoisted(() => ({ usageDataEnabled: vi.fn(() => false), recordTelemetry: vi.fn() }))
vi.mock("../../telemetry", () => usage)

async function call(body?: unknown, suffix = "") {
  const { req, res, next, sendBody } = createMockReqRes(body ? "POST" : "GET", "/", {
    headers: { "content-type": "application/json", authorization: "private" }, body: JSON.stringify(body),
  })
  getRouteHandler(routes, "/api/feedback" + suffix)(req, res, next)
  sendBody()
  await vi.waitFor(() => expect(res.writableEnded).toBe(true))
  return { status: res._getStatus(), body: JSON.parse(res._getData()) }
}

afterEach(() => {
  vi.unstubAllGlobals()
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

it("rejects extra data and propagates failures without echoing or retrying", async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response("private", { status: 429 })).mockRejectedValue(new Error("private"))
  vi.stubGlobal("fetch", send)
  expect((await call({ message: "Hi", session: "private" })).status).toBe(400)
  expect((await call({ message: "Hi", system: "other" })).status).toBe(400)
  expect((await call({ message: "x".repeat(17000) })).status).toBe(413)
  expect((await call({ message: "Hello" })).status).toBe(429)
  expect(await call({ message: "Hello" })).toEqual({ status: 502, body: { error: "Delivery unconfirmed" } })
  expect(send).toHaveBeenCalledTimes(2)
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
