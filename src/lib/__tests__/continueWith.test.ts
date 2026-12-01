import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { makeProviderUpdateInfo, makeToolCall, makeTurn } from "@/__tests__/fixtures"

const mocks = vi.hoisted(() => ({ fetchProviderUpdates: vi.fn() }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.fetchProviderUpdates,
}))

import { _resetAgentAvailabilityForTests, refreshAgentAvailability } from "@/lib/agents/availability"
import { registerContinueWith, unansweredRequest, useContinueWith } from "@/lib/agents/continueWith"

describe("useContinueWith", () => {
  let withdraw = () => {}

  beforeEach(() => _resetAgentAvailabilityForTests())
  afterEach(() => {
    withdraw()
    withdraw = () => {}
  })

  async function machine(...signedIn: Array<"claude" | "codex">) {
    mocks.fetchProviderUpdates.mockResolvedValue((["claude", "codex"] as const).map((provider) =>
      makeProviderUpdateInfo({ provider, signedIn: signedIn.includes(provider) })))
    await refreshAgentAvailability()
  }

  it("offers another agent that is set up, started the way the app registered", async () => {
    await machine("codex")
    const run = vi.fn()
    withdraw = registerContinueWith(run)
    const { result } = renderHook(() => useContinueWith("claude"))

    expect(result.current?.kind).toBe("codex")
    result.current?.start()
    expect(run).toHaveBeenCalledExactlyOnceWith("codex")
  })

  it("offers none when no other agent is set up", async () => {
    await machine("claude")
    withdraw = registerContinueWith(vi.fn())

    expect(renderHook(() => useContinueWith("claude")).result.current).toBeNull()
  })

  it("offers none until the app says how", async () => {
    await machine("claude", "codex")
    const { result } = renderHook(() => useContinueWith("claude"))
    expect(result.current).toBeNull()

    act(() => { withdraw = registerContinueWith(vi.fn()) })
    expect(result.current?.kind).toBe("codex")

    act(() => withdraw())
    expect(result.current).toBeNull()
  })
})

describe("unansweredRequest", () => {
  const signedOut = ["Invalid API key · Fix external API key"]
  const refusedTurn = (turn: Parameters<typeof makeTurn>[0]) => makeTurn({ assistantText: signedOut, tokenUsage: null, toolCalls: [], ...turn })
  const image = { type: "image" as const, source: { type: "base64" as const, data: "cG5n", media_type: "image/png" } }

  it("is the last request when every reply only said the agent was signed out", () => {
    expect(unansweredRequest({ turns: [
      refusedTurn({ userMessage: "first" }),
      refusedTurn({ userMessage: [{ type: "text", text: " second " }, image], assistantText: ["", ...signedOut] }),
    ] })).toEqual({ text: "second", images: [{ data: "cG5n", mediaType: "image/png" }] })
  })

  it("is the images alone when no text came with them, and a request with no reply at all counts", () => {
    expect(unansweredRequest({ turns: [refusedTurn({ userMessage: [image], assistantText: [] })] }))
      .toEqual({ text: "", images: [{ data: "cG5n", mediaType: "image/png" }] })
  })

  it("is nothing once any turn did any work", () => {
    const refused = refusedTurn({ userMessage: "again" })
    expect(unansweredRequest({ turns: [makeTurn({ assistantText: ["Done."] }), refused] })).toBeNull()
    expect(unansweredRequest({ turns: [refusedTurn({ assistantText: [], toolCalls: [makeToolCall()] }), refused] })).toBeNull()
  })

  it("is nothing when a model wrote what only reads like a refusal", () => {
    expect(unansweredRequest({ turns: [makeTurn({ assistantText: ["The API returned status 401."] }), refusedTurn({ userMessage: "again" })] })).toBeNull()
  })

  it("is nothing without a request to repeat", () => {
    expect(unansweredRequest(null)).toBeNull()
    expect(unansweredRequest({ turns: [] })).toBeNull()
    expect(unansweredRequest({ turns: [refusedTurn({ userMessage: null })] })).toBeNull()
  })
})
