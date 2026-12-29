import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ChatInputSettings } from "../ChatInputSettings"
import { resetDynamicModelOptions } from "@/lib/utils"

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  resetDynamicModelOptions()
})

describe("ChatInputSettings mobile", () => {
  it("opens a bottom sheet with the core controls and applies selections", async () => {
    const user = userEvent.setup()
    const onAgentKindChange = vi.fn()
    const onModelChange = vi.fn()
    const onEffortChange = vi.fn()
    const onFastModeEnabledChange = vi.fn()
    const onPermissionModeChange = vi.fn()

    render(
      <ChatInputSettings
        mobile
        agentKind="codex"
        onAgentKindChange={onAgentKindChange}
        selectedModel="gpt-6-sol"
        onModelChange={onModelChange}
        selectedEffort="medium"
        onEffortChange={onEffortChange}
        fastModeEnabled={false}
        onFastModeEnabledChange={onFastModeEnabledChange}
        permissionMode="default"
        onPermissionModeChange={onPermissionModeChange}
        isNewSession
        accountPicker={<button type="button">Work account</button>}
        mobileExtra={<button type="button">Set goal</button>}
      />,
    )

    expect(screen.queryByRole("dialog", { name: "Session controls" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Session controls" }))

    const sheet = await screen.findByRole("dialog", { name: "Session controls" })
    expect(within(sheet).getByRole("heading", { name: "Model and behavior" })).toBeInTheDocument()
    expect(within(sheet).getByRole("heading", { name: "Long-running goal" })).toBeInTheDocument()
    expect(within(sheet).getByRole("button", { name: "Set goal" })).toBeInTheDocument()
    expect(within(sheet).getByRole("button", { name: "Work account" })).toBeInTheDocument()

    const agentSelect = within(sheet).getByRole("combobox", { name: "Agent" })
    const modelSelect = within(sheet).getByRole("combobox", { name: "Model" })
    const effortSelect = within(sheet).getByRole("combobox", { name: "Reasoning effort" })
    const accessSelect = within(sheet).getByRole("combobox", { name: "Access policy" })
    expect(agentSelect).toHaveTextContent("Codex")
    expect(modelSelect).toHaveTextContent("GPT-6 Sol")
    expect(effortSelect).toHaveTextContent("Medium")
    const selectOption = async (trigger: HTMLElement, name: string) => {
      await user.click(trigger)
      const option = await screen.findByRole("option", { name })
      await user.click(option)
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"))
    }

    await selectOption(agentSelect, "Claude")
    await selectOption(modelSelect, "GPT-6.1 Terra")
    await selectOption(effortSelect, "High")
    await selectOption(accessSelect, "Read only")
    await user.click(within(sheet).getByRole("button", { name: "Standard" }))

    expect(onAgentKindChange).toHaveBeenCalledWith("claude")
    expect(onModelChange).toHaveBeenCalledWith("gpt-6.1-terra")
    expect(onEffortChange).toHaveBeenCalledWith("high")
    expect(onPermissionModeChange).toHaveBeenCalledWith("plan")
    expect(onFastModeEnabledChange).toHaveBeenCalledWith(true)
    // Four sequential Radix select round-trips, each animated. ~1s locally,
    // ~7s on the Windows runner, which overran the 5s default.
  }, 20_000)

  it("keeps advanced worktree, Ultracode, and MCP actions available", async () => {
    const user = userEvent.setup()
    const onWorktreeEnabledChange = vi.fn()
    const onUltracodeEnabledChange = vi.fn()
    const onToggleMcpServer = vi.fn()
    const onRefreshMcpServers = vi.fn()
    const onMcpAuth = vi.fn()

    render(
      <ChatInputSettings
        mobile
        agentKind="claude"
        selectedModel="fable"
        onModelChange={vi.fn()}
        selectedEffort="high"
        onEffortChange={vi.fn()}
        isNewSession
        worktreeEnabled={false}
        onWorktreeEnabledChange={onWorktreeEnabledChange}
        ultracodeEnabled={false}
        onUltracodeEnabledChange={onUltracodeEnabledChange}
        mcpServers={[
          { name: "filesystem", status: "connected" },
          { name: "github", status: "needs_auth" },
        ]}
        selectedMcpServers={[]}
        onToggleMcpServer={onToggleMcpServer}
        onRefreshMcpServers={onRefreshMcpServers}
        onMcpAuth={onMcpAuth}
      />,
    )

    await user.click(screen.getByRole("button", { name: "Session controls" }))
    const sheet = await screen.findByRole("dialog", { name: "Session controls" })

    await user.click(within(sheet).getByRole("button", { name: "Worktree" }))
    await user.click(within(sheet).getByRole("button", { name: "Ultracode" }))
    await user.click(within(sheet).getByRole("button", { name: /Refresh MCP status/i }))
    await user.click(within(sheet).getByRole("button", { name: /filesystem/i }))
    await user.click(within(sheet).getByRole("button", { name: /github/i }))

    expect(onWorktreeEnabledChange).toHaveBeenCalledWith(true)
    expect(onUltracodeEnabledChange).toHaveBeenCalledWith(true)
    expect(onRefreshMcpServers).toHaveBeenCalledOnce()
    expect(onToggleMcpServer).toHaveBeenCalledWith("filesystem")
    expect(onMcpAuth).toHaveBeenCalledWith("github")
  })

  it("explains full access once, then enables it directly", async () => {
    localStorage.removeItem("cogpit:full-access-explained")
    const user = userEvent.setup()
    const onPermissionModeChange = vi.fn()

    render(
      <ChatInputSettings
        mobile
        agentKind="codex"
        selectedModel="gpt-6-sol"
        onModelChange={vi.fn()}
        selectedEffort="medium"
        onEffortChange={vi.fn()}
        permissionMode="default"
        onPermissionModeChange={onPermissionModeChange}
        isNewSession
      />,
    )

    await user.click(screen.getByRole("button", { name: "Session controls" }))
    const sheet = await screen.findByRole("dialog", { name: "Session controls" })
    await user.click(within(sheet).getByRole("combobox", { name: "Access policy" }))
    await user.click(await screen.findByRole("option", { name: "Full access" }))

    expect(onPermissionModeChange).not.toHaveBeenCalled()
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Use Full access" }))
    expect(onPermissionModeChange).toHaveBeenCalledExactlyOnceWith("bypassPermissions")

    await user.click(within(sheet).getByRole("combobox", { name: "Access policy" }))
    await user.click(await screen.findByRole("option", { name: "Full access" }))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onPermissionModeChange).toHaveBeenCalledTimes(2)
  })
})
