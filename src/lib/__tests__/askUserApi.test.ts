import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { joinMultiSelect, submitUserQuestionAnswers } from "@/lib/askUserApi"
import { __resetIdentityForTest, setActiveIdentity } from "@/lib/device"

function ok(status = 200): Response {
  return new Response(null, { status })
}

function lastCall(): [string, RequestInit] {
  const calls = vi.mocked(fetch).mock.calls
  const [url, init] = calls[calls.length - 1]
  return [String(url), init as RequestInit]
}

describe("submitUserQuestionAnswers", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok()))
    history.pushState({}, "", "/")
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    history.pushState({}, "", "/")
  })

  it("names the session on the host route", async () => {
    await submitUserQuestionAnswers("sess-1", "tu-1", { "Pick one": "a" })
    const [url, init] = lastCall()
    expect(url).toBe("/api/ask-user-answer")
    expect(JSON.parse(init.body as string)).toEqual({
      commandId: expect.any(String),
      sessionId: "sess-1",
      toolUseId: "tu-1",
      answers: { "Pick one": "a" },
    })
  })

  it("says how a question went unanswered, on either route", async () => {
    await submitUserQuestionAnswers("sess-1", "tu-1", [], "skipped")
    expect(JSON.parse(lastCall()[1].body as string)).toMatchObject({ toolUseId: "tu-1", answers: [], unanswered: "skipped" })
    history.pushState({}, "", "/shared/sess-1")
    await submitUserQuestionAnswers("sess-1", "tu-1", "teal", "replied_in_chat")
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ toolUseId: "tu-1", answers: "teal", unanswered: "replied_in_chat" })
  })

  it("uses the token-scoped route and names no session when the page is a share", async () => {
    history.pushState({}, "", "/shared/sess-1")
    await submitUserQuestionAnswers("sess-1", "tu-1", { "Pick one": "a" })
    const [url, init] = lastCall()
    expect(url).toBe("/api/share/answer")
    const body = JSON.parse(init.body as string)
    expect(body).toEqual({ toolUseId: "tu-1", answers: { "Pick one": "a" } })
    expect(body).not.toHaveProperty("sessionId")
  })

  it("reports a 404 as gone on either route", async () => {
    vi.mocked(fetch).mockResolvedValue(ok(404))
    expect(await submitUserQuestionAnswers("s", "t", {})).toEqual({ ok: false, gone: true })
    history.pushState({}, "", "/shared/s")
    expect(await submitUserQuestionAnswers("s", "t", {})).toEqual({ ok: false, gone: true })
  })

  it("does not offer a 404 as a message once the browser is on another machine or account", async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => { history.pushState({}, "", "/d/dev_x/"); return ok(404) })
    expect(await submitUserQuestionAnswers("s", "t", {})).toEqual({ ok: false, gone: false })
    vi.mocked(fetch).mockImplementationOnce(async () => { setActiveIdentity("u_bob"); return ok(404) })
    expect(await submitUserQuestionAnswers("s", "t", {})).toEqual({ ok: false, gone: false })
    __resetIdentityForTest()
  })

  it("does not offer a 404 as a message when an attempt before may have answered", async () => {
    vi.useFakeTimers()
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(ok(404))
    const answered = submitUserQuestionAnswers("s", "t", {})
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await answered).toEqual({ ok: false, gone: false })
    vi.useRealTimers()
  })

  it("waits long only for a caller that shows the wait, which can cancel it", async () => {
    vi.useFakeTimers()
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"))
    const quiet = vi.fn()
    void submitUserQuestionAnswers("s", "t", {}).then(quiet)
    const shown = vi.fn()
    const cancel = new AbortController()
    const onWaiting = vi.fn()
    void submitUserQuestionAnswers("s", "t2", {}, undefined, { signal: cancel.signal, onWaiting }).then(shown)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(quiet).toHaveBeenCalledWith({ ok: false, gone: false })
    expect(shown).not.toHaveBeenCalled()
    expect(onWaiting.mock.calls).toEqual([[true]])
    cancel.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(shown).toHaveBeenCalledWith({ ok: false, gone: false })
    expect(onWaiting.mock.calls).toEqual([[true], [false]])
    vi.useRealTimers()
  })

  it("resolves rather than throwing when the request fails", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"))
    expect(await submitUserQuestionAnswers("s", "t", {})).toEqual({ ok: false, gone: false })
  })
})

describe("joinMultiSelect", () => {
  it("joins on the separator AskUserAnswerForm splits on", () => {
    expect(joinMultiSelect(["a", "b"])).toBe("a, b")
  })
})
