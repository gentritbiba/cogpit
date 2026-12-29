import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), hello: vi.fn(), current: true, deviceId: "dev_a" }))
vi.mock("@/lib/auth", () => ({ authFetch: (url: string, init: RequestInit) => url === "/api/hello" ? mocks.hello(url, init) : mocks.authFetch(url, init) }))
const pin = () => ({ deviceId: mocks.deviceId, revision: 1, account: null, current: () => mocks.current })
vi.mock("@/lib/device", () => ({ LOCAL_DEVICE_ID: "local", pinActiveDevice: () => pin() }))

import { DELIVERY_PATIENCE_MS, __resetDeliveriesForTest, deliverCommand, deliveriesSettled, sendInOrder } from "@/lib/commandDelivery"

const offline = () => Promise.reject(new TypeError("Failed to fetch"))
const accepted = () => Promise.resolve(Response.json({ success: true }, { status: 202 }))
const gateway = (headers: HeadersInit) => Promise.resolve(new Response("{}", { status: 502, headers }))
const sent = () => mocks.authFetch.mock.calls.map(([, init]) => JSON.parse(init.body) as { commandId: string; message: string; repeated?: true })
const send = (message: string, options: { signal?: AbortSignal; onWaiting?: (waiting: boolean) => void } = {}, sessionId = "s1") => {
  const signal = options.signal ?? new AbortController().signal
  return sendInOrder(sessionId, { signal, pin: pin() }, (deadline) => deliverCommand("/api/send-message", { sessionId, message }, { ...options, signal, deadline }))
}

describe("deliverCommand", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.authFetch.mockReset()
    mocks.hello.mockReset().mockImplementation(() => Promise.resolve(Response.json({ sessionApi: 2 })))
    mocks.current = true
    mocks.deviceId = "dev_a"
    __resetDeliveriesForTest()
  })
  afterEach(() => vi.useRealTimers())

  it("sends once and reports no wait when the connection is fine", async () => {
    mocks.authFetch.mockImplementation(accepted)
    const onWaiting = vi.fn()
    expect((await send("hi", { onWaiting })).status).toBe(202)
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
    expect(onWaiting).not.toHaveBeenCalled()
  })

  it("keeps trying one command, to the machine it was sent from, until the connection is back", async () => {
    mocks.authFetch.mockImplementationOnce(offline).mockImplementationOnce(offline).mockImplementation(accepted)
    const onWaiting = vi.fn()
    const delivery = send("hi", { onWaiting })
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await delivery).status).toBe(202)
    expect(new Set(sent().map((body) => body.commandId)).size).toBe(1)
    expect(mocks.authFetch.mock.calls.map(([, init]) => init.pin.deviceId)).toEqual(["dev_a", "dev_a", "dev_a"])
    expect(onWaiting.mock.calls).toEqual([[true], [false]])
  })

  it("tries again at once when the browser comes back online", async () => {
    mocks.authFetch.mockImplementationOnce(offline).mockImplementation(accepted)
    const delivery = send("hi")
    await vi.advanceTimersByTimeAsync(0)
    window.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(0)
    expect((await delivery).ok).toBe(true)
  })

  it.each([
    ["the hub cannot reach the machine", { "Content-Type": "application/json", "X-Cogpit-Hub-Error": "DEVICE_UNREACHABLE" }],
    ["a gateway answers with its own page", { "Content-Type": "text/html" }],
  ])("waits when %s", async (_name, headers) => {
    mocks.authFetch.mockImplementationOnce(() => gateway(headers)).mockImplementation(accepted)
    const delivery = send("hi")
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await delivery).status).toBe(202)
  })

  it("returns the server's own refusal, and passes on an error that is not the connection's", async () => {
    mocks.authFetch.mockImplementationOnce(() => gateway({ "Content-Type": "application/json" }))
    expect((await send("hi")).status).toBe(502)
    mocks.authFetch.mockRejectedValueOnce(new Error("Authentication required"))
    await expect(send("hi")).rejects.toThrow("Authentication required")
    expect(mocks.authFetch).toHaveBeenCalledTimes(2)
  })

  it("sends messages written while waiting in the order they were written", async () => {
    mocks.authFetch.mockImplementation(offline)
    const first = send("first")
    await vi.advanceTimersByTimeAsync(0)
    const second = send("second")
    const third = send("third")
    await vi.advanceTimersByTimeAsync(3_000)
    expect(new Set(sent().map((body) => body.message))).toEqual(new Set(["first"]))
    mocks.authFetch.mockClear()
    mocks.authFetch.mockImplementation(accepted)
    await vi.advanceTimersByTimeAsync(10_000)
    await Promise.all([first, second, third])
    expect(sent().map((body) => body.message)).toEqual(["first", "second", "third"])
  })

  it("keeps the order when a message is sent before the one ahead of it has failed", async () => {
    let fail!: (error: Error) => void
    mocks.authFetch.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject })).mockImplementation(accepted)
    const first = send("first")
    const second = send("second")
    await vi.advanceTimersByTimeAsync(0)
    expect(sent().map((body) => body.message)).toEqual(["first"])
    fail(new TypeError("Failed to fetch"))
    await vi.advanceTimersByTimeAsync(1_000)
    await Promise.all([first, second])
    expect(sent().map((body) => body.message)).toEqual(["first", "first", "second"])
  })

  it("keeps the order while a message is sent again after the server refused it", async () => {
    const refused = () => Promise.resolve(Response.json({ error: "model" }, { status: 400 }))
    mocks.authFetch.mockImplementationOnce(refused).mockImplementation(accepted)
    const { signal } = new AbortController()
    const attempt = (message: string) => deliverCommand("/api/send-message", { sessionId: "s1", message })
    const first = sendInOrder("s1", { signal, pin: pin() }, async () => {
      const response = await attempt("first")
      return response.ok ? response : attempt("first, other model")
    })
    await Promise.all([first, send("second")])
    expect(sent().map((body) => body.message)).toEqual(["first", "first, other model", "second"])
  })

  it("lets a question's answer pass a message whose response is held open", async () => {
    mocks.authFetch.mockImplementationOnce(() => new Promise(() => {})).mockImplementation(accepted)
    void send("first")
    expect((await deliverCommand("/api/ask-user-answer", { sessionId: "s1", toolUseId: "t1", answers: "Yes" })).ok).toBe(true)
  })

  it("never repeats a command to a machine that would deliver it twice", async () => {
    mocks.authFetch.mockImplementation(offline)
    mocks.hello.mockImplementationOnce(offline).mockImplementation(() => Promise.resolve(Response.json({ version: "3.0.1" })))
    const onWaiting = vi.fn()
    const refused = expect(send("hi", { onWaiting })).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(5_000)
    await refused
    expect(mocks.hello).toHaveBeenCalledTimes(2)
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
    expect(onWaiting.mock.calls).toEqual([[true], [false]])
  })

  it("repeats an answer only to a machine that takes a repeated one once", async () => {
    const answer = () => deliverCommand("/api/ask-user-answer", { sessionId: "s1", toolUseId: "t1", answers: "Yes" })
    mocks.authFetch.mockImplementationOnce(offline).mockImplementation(accepted)
    const refused = expect(answer()).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(1_000)
    await refused
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)

    mocks.hello.mockImplementation(() => Promise.resolve(Response.json({ sessionApi: 2, answerReceipts: 1 })))
    mocks.authFetch.mockImplementationOnce(offline)
    const repeated = answer()
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await repeated).ok).toBe(true)
    expect(sent().slice(-2).map((body) => body.repeated)).toEqual([undefined, true])
  })

  it("sends nothing past its deadline, however slowly the machine says what it is", async () => {
    mocks.authFetch.mockImplementation(offline)
    mocks.hello.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(Response.json({ sessionApi: 2 })), 60_000)))
    const late = expect(deliverCommand("/api/send-message", { sessionId: "s1", message: "hi" }, { deadline: Date.now() + 15_000 })).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(15_000)
    await late
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
    await expect(deliverCommand("/api/send-message", { sessionId: "s1", message: "hi" }, { deadline: Date.now() })).rejects.toThrow("This was not sent")
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
  })

  it("stops at its deadline while the machine stays out of reach", async () => {
    mocks.authFetch.mockImplementation(offline)
    mocks.hello.mockImplementation(offline)
    const late = expect(deliverCommand("/api/send-message", { sessionId: "s1", message: "hi" }, { deadline: Date.now() + 15_000 })).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(15_100)
    await late
    const probes = mocks.hello.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.hello).toHaveBeenCalledTimes(probes)
  })

  it("asks a machine once, and this one never", async () => {
    mocks.authFetch.mockImplementationOnce(offline).mockImplementationOnce(offline).mockImplementation(accepted)
    const remote = send("hi")
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await remote).ok).toBe(true)
    expect(mocks.hello).toHaveBeenCalledTimes(1)
    mocks.deviceId = "local"
    mocks.authFetch.mockImplementationOnce(offline)
    const local = send("hi")
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await local).ok).toBe(true)
    expect(mocks.hello).toHaveBeenCalledTimes(1)
  })

  it("does not hold another session's message", async () => {
    mocks.authFetch.mockImplementationOnce(() => new Promise(() => {})).mockImplementation(accepted)
    const stuck = new AbortController()
    void send("first", { signal: stuck.signal })
    expect((await send("other", {}, "another")).ok).toBe(true)
  })

  it("gives up on a message whose turn never comes, and never sends it", async () => {
    mocks.authFetch.mockImplementation(() => new Promise(() => {}))
    void send("first")
    const late = expect(send("second")).rejects.toThrow("This was not sent")
    await vi.advanceTimersByTimeAsync(DELIVERY_PATIENCE_MS)
    await late
    expect(sent().map((body) => body.message)).toEqual(["first"])
  })

  it("tries a machine's waiting message at once when it is reachable again, and says when it is through", async () => {
    mocks.authFetch.mockImplementationOnce(offline).mockImplementation(accepted)
    const delivery = send("hi")
    await vi.advanceTimersByTimeAsync(0)
    const settled = vi.fn()
    void deliveriesSettled("dev_a").then(settled)
    expect((await delivery).ok).toBe(true)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalled()
    await expect(deliveriesSettled("dev_b")).resolves.toBeUndefined()
  })

  it("stops when cancelled, and lets the next message go", async () => {
    mocks.authFetch.mockImplementation(offline)
    const cancel = new AbortController()
    const first = send("first", { signal: cancel.signal })
    const refused = expect(first).rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(0)
    const second = send("second")
    cancel.abort()
    await refused
    mocks.authFetch.mockClear()
    mocks.authFetch.mockImplementation(accepted)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await second).ok).toBe(true)
    expect(sent().map((body) => body.message)).toEqual(["second"])
  })

  it("gives up after its patience, or once another account is signed in", async () => {
    mocks.authFetch.mockImplementation(offline)
    const late = expect(send("hi")).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(DELIVERY_PATIENCE_MS + 10_000)
    await late

    mocks.authFetch.mockClear()
    const switched = expect(send("hi")).rejects.toThrow("Delivery could not be confirmed")
    await vi.advanceTimersByTimeAsync(0)
    mocks.current = false
    await vi.advanceTimersByTimeAsync(1_000)
    await switched
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
  })
})
