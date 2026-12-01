import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { makeProviderUpdateInfo } from "@/__tests__/fixtures"

const mocks = vi.hoisted(() => ({ fetchProviderUpdates: vi.fn(), openAgentCheck: vi.fn() }))
vi.mock("@/lib/providerUpdates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providerUpdates")>()),
  fetchProviderUpdates: mocks.fetchProviderUpdates,
}))
vi.mock("@/components/AgentCheck/AgentCheckHost", () => ({ openAgentCheck: mocks.openAgentCheck }))

import { ChatInputSettings } from "../ChatInputSettings"
import { _resetAgentAvailabilityForTests } from "@/lib/agents/availability"
import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import { NO_CAPABILITIES } from "../../../../shared/contracts/identity"

const ready = (provider: "claude" | "codex" | "copilot" | "acp") => makeProviderUpdateInfo({ provider })
const signedOut = (provider: "claude" | "codex") => makeProviderUpdateInfo({ provider, signedIn: false })
const missing = (provider: "claude" | "codex" | "copilot" | "acp") =>
  makeProviderUpdateInfo({ provider, installed: false, signedIn: "unknown", binaryPath: null, status: "not-installed" })

beforeEach(() => _resetAgentAvailabilityForTests())
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  __resetCapabilitiesForTest()
})

/** Someone who may not set agents up on this server. */
function signInMember() {
  setMe({ authenticated: true, edition: "team", user: { id: "m", username: "m", displayName: "M" }, capabilities: NO_CAPABILITIES })
}

function openPicker(agentKind: "claude" | "codex", mobile = false) {
  render(<ChatInputSettings mobile={mobile} agentKind={agentKind} onAgentKindChange={vi.fn()} selectedModel="" onModelChange={vi.fn()}
    selectedEffort="high" onEffortChange={vi.fn()} isNewSession />)
  if (mobile) {
    fireEvent.click(screen.getByRole("button", { name: "Session controls" }))
    return document.body
  }
  fireEvent.click(screen.getByRole("button", { name: agentKind === "claude" ? /^Claude/ : /^Codex/ }))
  return screen.getByRole("dialog", { name: "Model settings" })
}

function providers(panel: HTMLElement) {
  const list = within(panel).queryByRole("radiogroup", { name: "Provider" })
  return list && within(list).getAllByRole("radio").map((option) => option.textContent)
}

describe("provider availability in the picker", () => {
  it("offers only the agents that are set up", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), signedOut("codex"), missing("copilot"), ready("acp")])
    const panel = openPicker("claude")

    await waitFor(() => expect(providers(panel)).toEqual(["Claude", "ACP"]))
  })

  it("keeps the selected agent listed while it is not set up", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), signedOut("codex"), missing("copilot"), missing("acp")])
    const panel = openPicker("codex")

    await waitFor(() => expect(providers(panel)).toEqual(["Claude", "Codex"]))
  })

  it("offers the agents a person could install while none is set up", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([signedOut("claude"), missing("codex"), missing("copilot"), missing("acp")])
    const panel = openPicker("claude")

    await waitFor(() => expect(mocks.fetchProviderUpdates).toHaveBeenCalled())
    expect(providers(panel)).toEqual(expect.arrayContaining(["Claude", "Codex", "Copilot"]))
    expect(providers(panel)).not.toContain("ACP")
  })

  it("takes whoever may set agents up to the agent check", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), missing("codex")])
    const panel = openPicker("claude")
    await waitFor(() => expect(providers(panel)).toEqual(["Claude"]))

    fireEvent.click(within(panel).getByRole("button", { name: "Set up another" }))

    expect(mocks.openAgentCheck).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Model settings" })).not.toBeInTheDocument())
  })

  it("shows someone who may not a choice only when there is one", async () => {
    signInMember()
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), ready("codex")])
    const panel = openPicker("claude")
    await waitFor(() => expect(providers(panel)).toEqual(["Claude", "Codex"]))
    expect(within(panel).queryByRole("button", { name: "Set up another" })).not.toBeInTheDocument()
    cleanup()

    _resetAgentAvailabilityForTests()
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), signedOut("codex")])
    const alone = openPicker("claude")
    await waitFor(() => expect(providers(alone)).toBeNull())
    expect(within(alone).getByRole("radiogroup", { name: "Model" })).toBeInTheDocument()
  })

  it("does the same in the phone's agent list", async () => {
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), ready("codex"), missing("copilot"), missing("acp")])
    openPicker("claude", true)
    fireEvent.click(await screen.findByRole("combobox", { name: "Agent" }))
    await waitFor(() => expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Claude", "Codex"]))
    cleanup()

    _resetAgentAvailabilityForTests()
    mocks.fetchProviderUpdates.mockResolvedValue([ready("claude"), signedOut("codex")])
    openPicker("claude", true)
    expect(await screen.findByRole("combobox", { name: "Model" })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Agent" })).not.toBeInTheDocument())
  })
})
