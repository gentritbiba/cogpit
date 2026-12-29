import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { makeProviderUpdateInfo } from "@/__tests__/fixtures"

const mocks = vi.hoisted(() => ({ providerUpdates: vi.fn(), instances: [] as Array<{ id: string; agent: string; label: string }> }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.providerUpdates,
}))
vi.mock("@/lib/auth", () => ({ authFetch: async () => new Response(JSON.stringify({ instances: mocks.instances })) }))
vi.mock("@/hooks/useModelOptions", () => ({ useModelOptions: () => [] }))

import { _resetAgentAvailabilityForTests } from "@/lib/agents/availability"
import { ReviewSessionDialog } from "../ReviewSessionDialog"

async function providerSelect() {
  render(
    <ReviewSessionDialog
      pluginName="GitHub"
      request={{ purpose: "work", number: 7, headSha: "abcdef1234567" } as Parameters<typeof ReviewSessionDialog>[0]["request"]}
      projectPath="/repo"
      start={vi.fn()}
      onStarted={vi.fn()}
      onClose={vi.fn()}
    />,
  )
  await act(async () => {})
  const provider = screen.getByLabelText<HTMLSelectElement>("Provider")
  return { value: provider.value, offered: [...provider.options].map((option) => option.value) }
}

beforeEach(() => {
  _resetAgentAvailabilityForTests()
  mocks.instances = []
})

describe("the review session's provider", () => {
  it("starts on an agent that is set up, and offers only those", async () => {
    mocks.providerUpdates.mockResolvedValue([
      makeProviderUpdateInfo({ provider: "claude", signedIn: false }),
      makeProviderUpdateInfo({ provider: "codex" }),
    ])

    expect(await providerSelect()).toEqual({ value: "codex", offered: ["codex"] })
  })

  it("also offers an agent with an account of its own", async () => {
    mocks.providerUpdates.mockResolvedValue([
      makeProviderUpdateInfo({ provider: "claude", signedIn: false }),
      makeProviderUpdateInfo({ provider: "codex" }),
    ])
    mocks.instances = [{ id: "work", agent: "claude", label: "Work" }]

    expect(await providerSelect()).toEqual({ value: "codex", offered: ["claude", "codex"] })
  })

  it("starts on the agent's default account", async () => {
    mocks.providerUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude" }), defaultAccountId: "work" }])
    mocks.instances = [{ id: "work", agent: "claude", label: "Work" }]
    await providerSelect()
    expect(screen.getByLabelText<HTMLSelectElement>("Account").value).toBe("work")
  })
})
