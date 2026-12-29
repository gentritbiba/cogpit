import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { makeProviderUpdateInfo } from "@/__tests__/fixtures"

const mocks = vi.hoisted(() => ({ fetchProviderUpdates: vi.fn(), runProviderUpdate: vi.fn() }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.fetchProviderUpdates,
  runProviderUpdate: mocks.runProviderUpdate,
}))

import {
  _resetAgentAvailabilityForTests,
  chooseAgent,
  knownDefaultAccount,
  isAgentSetUp,
  loadAgentAvailability,
  readAgentAvailability,
  agentAvailabilityScope,
  refreshAgentAvailability,
  replaceAgentAvailability,
  setUpAgents,
  useAgentAvailability,
} from "@/lib/agents/availability"
import { useProviderUpdates } from "@/hooks/useProviderUpdates"
import type { ProviderUpdateInfo } from "@/lib/providerUpdates"

const onMachine = (binaryPath: string) => [makeProviderUpdateInfo({ binaryPath })]
const goTo = (path: string) => window.history.pushState(null, "", path)

beforeEach(() => {
  _resetAgentAvailabilityForTests()
  goTo("/")
})
afterEach(() => {
  goTo("/")
  vi.clearAllMocks()
})

describe("useAgentAvailability", () => {
  it("asks each machine for itself when the active device changes, in both directions", async () => {
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/local/claude")).mockResolvedValueOnce(onMachine("/box/claude"))
    const { result, rerender } = renderHook(() => useAgentAvailability())
    await waitFor(() => expect(result.current?.[0].binaryPath).toBe("/local/claude"))

    act(() => goTo("/d/box"))
    rerender()
    expect(result.current).toBeNull()
    await waitFor(() => expect(result.current?.[0].binaryPath).toBe("/box/claude"))

    act(() => goTo("/"))
    rerender()
    expect(result.current?.[0].binaryPath).toBe("/local/claude")
    expect(mocks.fetchProviderUpdates).toHaveBeenCalledTimes(2)
  })

  it("drops an answer that arrives after the device changed", async () => {
    let answerLocal!: (value: unknown) => void
    mocks.fetchProviderUpdates
      .mockReturnValueOnce(new Promise((resolve) => { answerLocal = resolve }))
      .mockResolvedValueOnce(onMachine("/box/claude"))
    const local = refreshAgentAvailability()

    goTo("/d/box")
    const { result } = renderHook(() => useAgentAvailability())
    await waitFor(() => expect(result.current?.[0].binaryPath).toBe("/box/claude"))

    answerLocal(onMachine("/local/claude"))
    await local
    expect(result.current?.[0].binaryPath).toBe("/box/claude")
    // The late local answer was not kept: going back asks the local machine again.
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/local/fresh"))
    goTo("/")
    const { result: back } = renderHook(() => useAgentAvailability())
    expect(back.current).toBeNull()
    await waitFor(() => expect(back.current?.[0].binaryPath).toBe("/local/fresh"))
  })

  it("files an update's result under the machine that ran it, not the one active when it lands", async () => {
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/local/claude")).mockResolvedValueOnce(onMachine("/box/claude"))
    let finishUpdate!: (value: unknown) => void
    mocks.runProviderUpdate.mockReturnValueOnce(new Promise((resolve) => { finishUpdate = resolve }))
    const updates = renderHook(() => useProviderUpdates())
    const local = renderHook(() => useAgentAvailability())
    await waitFor(() => expect(local.result.current?.[0].binaryPath).toBe("/local/claude"))

    let running!: Promise<void>
    act(() => { running = updates.result.current.update("claude") })
    goTo("/d/box")
    const box = renderHook(() => useAgentAvailability())
    await waitFor(() => expect(box.result.current?.[0].binaryPath).toBe("/box/claude"))

    const updated = makeProviderUpdateInfo({ binaryPath: "/local/claude-updated", signInCommand: "/local/claude-updated auth login" })
    await act(async () => {
      finishUpdate({ provider: "claude", status: "succeeded", message: "Claude Code updated", output: null, info: updated })
      await running
    })
    box.rerender()
    expect(box.result.current?.[0]).toMatchObject({ binaryPath: "/box/claude", signInCommand: "/usr/local/bin/claude auth login" })

    goTo("/")
    local.rerender()
    expect(local.result.current?.[0].binaryPath).toBe("/local/claude-updated")
  })
})

describe("which agents are set up", () => {
  const claude = makeProviderUpdateInfo({ provider: "claude" })
  const codex = makeProviderUpdateInfo({ provider: "codex" })
  const signedOut = (entry: ProviderUpdateInfo) => ({ ...entry, signedIn: false as const })
  const missing = (entry: ProviderUpdateInfo) => ({ ...entry, installed: false, signedIn: "unknown" as const })

  it("needs the agent installed and not signed out", () => {
    expect(isAgentSetUp([claude], "claude")).toBe(true)
    expect(isAgentSetUp([{ ...claude, signedIn: "unknown" }], "claude")).toBe(true)
    expect(isAgentSetUp([signedOut(claude)], "claude")).toBe(false)
    expect(isAgentSetUp([missing(claude)], "claude")).toBe(false)
  })

  it("trusts an agent the server has not answered for, or an older server that does not say", () => {
    expect(isAgentSetUp(null, "claude")).toBe(true)
    const { signedIn: _, ...older } = claude
    expect(isAgentSetUp([older as ProviderUpdateInfo], "claude")).toBe(true)
  })

  it("lists only the agents the server has answered for, default agent first", () => {
    expect(setUpAgents(null)).toEqual([])
    expect(setUpAgents([codex, claude])).toEqual(["claude", "codex"])
    expect(setUpAgents([codex, signedOut(claude)])).toEqual(["codex"])
  })

  it("chooses the first preferred agent that is set up, then any that is, then the first preferred", () => {
    expect(chooseAgent([claude, codex], ["codex", "claude"])).toBe("codex")
    expect(chooseAgent([claude, missing(codex)], ["codex", "claude"])).toBe("claude")
    expect(chooseAgent([signedOut(claude), codex], ["claude"])).toBe("codex")
    expect(chooseAgent([signedOut(claude), missing(codex)], ["codex", "claude"])).toBe("codex")
    expect(chooseAgent(null, ["codex", "claude"])).toBe("codex")
  })
})

describe("loadAgentAvailability", () => {
  afterEach(() => vi.useRealTimers())

  it("waits for the first answer, and reads it from then on", async () => {
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/local/claude"))
    expect(readAgentAvailability()).toBeNull()

    expect((await loadAgentAvailability())?.[0].binaryPath).toBe("/local/claude")
    expect((await loadAgentAvailability())?.[0].binaryPath).toBe("/local/claude")
    expect(readAgentAvailability()?.[0].binaryPath).toBe("/local/claude")
    expect(mocks.fetchProviderUpdates).toHaveBeenCalledOnce()
  })

  it("asks again once the answer is old, and makes do with it when the server is slow", async () => {
    vi.useFakeTimers()
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/old/claude"))
    await loadAgentAvailability()

    vi.advanceTimersByTime(60_000)
    mocks.fetchProviderUpdates.mockResolvedValueOnce(onMachine("/new/claude"))
    expect((await loadAgentAvailability())?.[0].binaryPath).toBe("/new/claude")

    vi.advanceTimersByTime(60_000)
    mocks.fetchProviderUpdates.mockReturnValueOnce(new Promise(() => {}))
    const late = loadAgentAvailability()
    await vi.advanceTimersByTimeAsync(1_500)
    expect((await late)?.[0].binaryPath).toBe("/new/claude")
  })

  it("has nothing to give when the check fails, or is slow to answer", async () => {
    mocks.fetchProviderUpdates.mockRejectedValueOnce(new Error("offline"))
    await expect(loadAgentAvailability()).resolves.toBeNull()

    vi.useFakeTimers()
    mocks.fetchProviderUpdates.mockReturnValueOnce(new Promise(() => {}))
    const settled = vi.fn()
    void loadAgentAvailability().then(settled)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("keeps the default account when an update's result does not name it", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude" }), defaultAccountId: "work" }])
    await refreshAgentAvailability()
    replaceAgentAvailability(makeProviderUpdateInfo({ provider: "claude" }), agentAvailabilityScope())
    expect(knownDefaultAccount(readAgentAvailability(), "claude")).toBe("work")
  })
})
