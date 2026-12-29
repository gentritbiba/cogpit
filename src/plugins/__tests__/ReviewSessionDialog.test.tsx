import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { makeProviderUpdateInfo } from "@/__tests__/fixtures"

const mocks = vi.hoisted(() => ({ providerUpdates: vi.fn(), status: 200, instances: [] as Array<{ id: string; agent: string; label: string; retired?: boolean }> }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.providerUpdates,
}))
vi.mock("@/lib/auth", () => ({ authFetch: async () => new Response(JSON.stringify({ instances: mocks.instances }), { status: mocks.status }) }))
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
  mocks.status = 200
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
    expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled()
  })

  it("starts nothing under an account it cannot name", async () => {
    mocks.providerUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude" }), defaultAccountId: "work" }])
    mocks.status = 502
    await providerSelect()
    const account = screen.getByLabelText<HTMLSelectElement>("Account")
    expect(account.selectedOptions[0]).toHaveTextContent("Account unavailable")
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled()
    fireEvent.change(account, { target: { value: "default" } })
    expect(screen.getByRole("button", { name: "Start session" })).toBeEnabled()
  })

  it("names a removed account but starts nothing under it", async () => {
    mocks.providerUpdates.mockResolvedValue([{ ...makeProviderUpdateInfo({ provider: "claude" }), defaultAccountId: "work" }])
    mocks.instances = [{ id: "work", agent: "claude", label: "Work", retired: true }]
    await providerSelect()
    expect(screen.getByLabelText<HTMLSelectElement>("Account").selectedOptions[0]).toHaveTextContent("Work (removed)")
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled()
  })

  it("asks for an account when nothing says which is the default", async () => {
    mocks.providerUpdates.mockRejectedValue(new Error("unavailable"))
    await providerSelect()
    expect(screen.getByLabelText<HTMLSelectElement>("Account").selectedOptions[0]).toHaveTextContent("Choose an account")
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled()
  })
})
