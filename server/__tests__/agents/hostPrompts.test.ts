// @vitest-environment node
import type { IncomingMessage } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import { __resetHostPromptsForTest, answerHostPrompt, listHostPrompts, raiseHostPrompt, type HostPrompt } from "../../agents/hostPrompts"

const jamie = {} as IncomingMessage
const someoneElse = {} as IncomingMessage
const prompt: HostPrompt = {
  sessionId: "session",
  serverName: "mail",
  message: "Connect mail",
  mode: "url",
  url: "https://example.com/start",
  staysOpen: true,
  fields: [],
  answerableBy: { allows: (req) => req === jamie, label: "Jamie" },
}

afterEach(() => __resetHostPromptsForTest())

describe("host prompts", () => {
  it("shows the prompt whole to whoever may answer, and without its link to anyone else", () => {
    void raiseHostPrompt(prompt, new AbortController().signal)
    expect(listHostPrompts(jamie)).toEqual([expect.objectContaining({ sessionId: "session", url: "https://example.com/start", staysOpen: true })])
    expect(listHostPrompts(jamie)[0]).not.toHaveProperty("waitingFor")
    const [seen] = listHostPrompts(someoneElse)
    expect(seen).toMatchObject({ message: "Connect mail", waitingFor: "Jamie" })
    expect(seen).not.toHaveProperty("url")
    expect(seen).not.toHaveProperty("answerableBy")
  })

  it("takes the answer of whoever may give it, once", async () => {
    const answered = raiseHostPrompt(prompt, new AbortController().signal)
    const { requestId } = listHostPrompts(jamie)[0]
    expect(() => answerHostPrompt(someoneElse, "session", requestId, { action: "accept" })).toThrow("Only Jamie can answer this")
    expect(answerHostPrompt(jamie, "another-session", requestId, { action: "accept" })).toBe(false)
    expect(answerHostPrompt(jamie, "session", requestId, { action: "decline" })).toBe(true)
    await expect(answered).resolves.toEqual({ action: "decline" })
    expect(answerHostPrompt(jamie, "session", requestId, { action: "accept" })).toBe(false)
    expect(listHostPrompts(jamie)).toEqual([])
  })

  it("comes down as cancelled when whoever raised it stops waiting", async () => {
    const controller = new AbortController()
    const answered = raiseHostPrompt(prompt, controller.signal)
    controller.abort()
    await expect(answered).resolves.toEqual({ action: "cancel" })
    expect(listHostPrompts(jamie)).toEqual([])
    await expect(raiseHostPrompt(prompt, controller.signal)).resolves.toEqual({ action: "cancel" })
  })

  it("lets anyone who reaches the session answer a prompt that names nobody", async () => {
    const answered = raiseHostPrompt({ ...prompt, answerableBy: undefined }, new AbortController().signal)
    const { requestId } = listHostPrompts(someoneElse)[0]
    expect(answerHostPrompt(someoneElse, "session", requestId, { action: "accept", content: { ok: true } })).toBe(true)
    await expect(answered).resolves.toEqual({ action: "accept", content: { ok: true } })
  })
})
