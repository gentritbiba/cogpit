import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { showSession } from "@/__tests__/sessionContextMock"
import { resetDynamicModelOptions, setDynamicModelOptions } from "@/lib/utils"
import { computeSessionDigest } from "../../../../shared/session/sessionDigest"
import type { RawMessage } from "../../../../shared/session/types"
import type { AgentKind } from "@/lib/agents"
import { ChatInputSettings } from "../ChatInputSettings"

vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({
  useSessionContextOptional: () => ({ sessionSource: { dirName: "-tmp-project", fileName: "s.jsonl" } }),
}))

const SIMPLE_VIEW = "cogpit:simple-view"

beforeEach(() => {
  localStorage.setItem(SIMPLE_VIEW, "1")
  setDynamicModelOptions("claude", [
    { value: "", label: "Default" },
    { value: "opus", label: "Opus", serviceTiers: [{ value: "fast", label: "Fast" }] },
  ])
  showSession({
    sessionId: "s",
    turns: [],
    digest: computeSessionDigest([{
      type: "assistant",
      message: { model: "claude-opus-4-5", usage: { input_tokens: 50_000, output_tokens: 1_000 } },
    } as RawMessage]),
  })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  resetDynamicModelOptions()
})

function renderSettings(agentKind: AgentKind, selectedModel = "", mobile = false) {
  render(
    <ChatInputSettings
      mobile={mobile}
      mobileExtra={<button type="button">Set goal</button>}
      agentKind={agentKind}
      selectedModel={selectedModel}
      onModelChange={vi.fn()}
      selectedEffort="high"
      onEffortChange={vi.fn()}
      onContextWindowTokensChange={vi.fn()}
      onFastModeEnabledChange={vi.fn()}
      onUltracodeEnabledChange={vi.fn()}
      permissionMode="default"
      onPermissionModeChange={vi.fn()}
      worktreeEnabled={false}
      onWorktreeEnabledChange={vi.fn()}
      mcpServers={[{ name: "github", status: "connected" }]}
      selectedMcpServers={[]}
      onToggleMcpServer={vi.fn()}
      onRefreshMcpServers={vi.fn()}
      onMcpAuth={vi.fn()}
      trailingExtra={<button type="button">Set goal</button>}
      isNewSession
    />,
  )
}

const chips = [/^Worktree$/, /^MCPs/, /^Set goal$/]
const quietChip = () => screen.getByRole("button", { name: /^Permissions: / }).closest("[data-quiet]")

describe("the composer's settings in the simple view", () => {
  it("leave out what a first task does not need, and quiet what stays", () => {
    renderSettings("claude")

    for (const name of chips) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/of context left$/)).not.toBeInTheDocument()
    expect(quietChip()).not.toBeNull()
  })

  it("keep them all outside it", () => {
    localStorage.setItem(SIMPLE_VIEW, "0")
    renderSettings("claude")

    for (const name of chips) expect(screen.getByRole("button", { name })).toBeInTheDocument()
    expect(screen.getByLabelText(/of context left$/)).toBeInTheDocument()
    expect(quietChip()).toBeNull()
  })

  it.each([
    ["claude", "opus", [/^Fast mode$/, /^Ultracode$/]],
    ["codex", "", [/^Fast mode$/, /^Context window:/]],
  ] as const)("keep only the model and how hard it thinks in the %s picker", (agentKind, model, modes) => {
    const openPicker = () => {
      renderSettings(agentKind, model)
      fireEvent.click(screen.getByRole("button", { name: agentKind === "claude" ? /^Claude/ : /^Codex/ }))
      const panel = screen.getByRole("dialog", { name: "Model settings" })
      expect(within(panel).getByRole("radiogroup", { name: "Model" })).toBeInTheDocument()
      expect(within(panel).getByRole("slider", { name: /Reasoning/ })).toBeInTheDocument()
      return panel
    }
    const simple = openPicker()
    for (const name of modes) expect(within(simple).queryByRole("button", { name })).not.toBeInTheDocument()
    cleanup()

    localStorage.setItem(SIMPLE_VIEW, "0")
    const full = openPicker()
    for (const name of modes) expect(within(full).getByRole("button", { name })).toBeInTheDocument()
  })

  it.each([
    ["claude", "opus", [/^Worktree$/, /^Ultracode$/, /github/, /^Standard$/, /^Set goal$/]],
    ["codex", "", [/^Context window:/, /^Set goal$/]],
  ] as const)("keep only the model, the effort and the access in the phone's %s sheet", async (agentKind, model, controls) => {
    const openSheet = async () => {
      renderSettings(agentKind, model, true)
      fireEvent.click(screen.getByRole("button", { name: "Session controls" }))
      const sheet = await screen.findByRole("dialog", { name: "Session controls" })
      for (const name of ["Model", "Reasoning effort", "Access policy"]) {
        expect(within(sheet).getByRole("combobox", { name })).toBeInTheDocument()
      }
      return sheet
    }
    const simple = await openSheet()
    for (const name of controls) expect(within(simple).queryByRole("button", { name })).not.toBeInTheDocument()
    cleanup()

    localStorage.setItem(SIMPLE_VIEW, "0")
    const full = await openSheet()
    for (const name of controls) expect(within(full).getByRole("button", { name })).toBeInTheDocument()
  })
})
