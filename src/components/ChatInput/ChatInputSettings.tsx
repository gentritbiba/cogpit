import { memo, useCallback, useState, type ReactNode } from "react"
import { useModelCapabilities } from "@/hooks/useModelCapabilities"
import { DEFAULT_AGENT_KIND, type AgentKind } from "@/lib/agents"
import type { PermissionMode } from "@/lib/permissions"
import { DesktopChatInputSettings } from "./settings/DesktopChatInputSettings"
import { useFullAccessConfirmation } from "./settings/FullAccessConfirm"
import { MobileChatInputSettings } from "./settings/MobileChatInputSettings"
import { friendlyModelName, resolveDefaultModelName } from "./settings/modelOptions"
import type { CommonSettingsControlProps, SettingOption } from "./settings/types"

export interface ChatInputSettingsProps {
  accountPicker?: ReactNode
  instanceId?: string
  agentKind?: AgentKind
  onAgentKindChange?: (agentKind: AgentKind) => void
  /** An agent the session can return to under an account of its own, set up or not under the default one. */
  accountAgentKind?: AgentKind | null
  selectedModel: string
  onModelChange: (model: string) => void
  selectedEffort: string
  onEffortChange: (effort: string) => void
  contextWindowTokens?: number | null
  onContextWindowTokensChange?: (tokens: number | null) => void
  fastModeEnabled?: boolean
  onFastModeEnabledChange?: (enabled: boolean) => void
  isNewSession: boolean
  worktreeEnabled?: boolean
  onWorktreeEnabledChange?: (enabled: boolean) => void
  /** Ultracode toggle state (standing workflow orchestration, at any effort) */
  ultracodeEnabled?: boolean
  /** Provided only when ultracode is available (Claude + new session + capable model) */
  onUltracodeEnabledChange?: (enabled: boolean) => void
  onApplySettings?: () => Promise<void>
  /** Model ID from the active session (e.g. "claude-opus-4-6"), used to resolve "Default" label */
  activeModelId?: string
  /** MCP servers available for this project */
  mcpServers?: Array<{ name: string; status: "connected" | "needs_auth" | "error" }>
  /** Currently selected MCP server names */
  selectedMcpServers?: string[]
  /** Toggle an MCP server on/off */
  onToggleMcpServer?: (name: string) => void
  /** Replace the whole MCP selection, for the picker's All/None actions */
  onSetMcpServers?: (names: string[]) => void
  /** Refresh MCP server status */
  onRefreshMcpServers?: () => void
  /** Loading MCP status */
  mcpLoading?: boolean
  /** Called when a needs-auth server is clicked */
  onMcpAuth?: (serverName: string) => void
  /** Current permission mode */
  permissionMode?: PermissionMode
  /** Called when permission mode changes */
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** Additional mobile-only controls rendered inside the settings sheet. */
  mobileExtra?: ReactNode
  /** Additional desktop-only controls appended to the settings row. */
  trailingExtra?: ReactNode
  /** Renders the compact mobile trigger and bottom sheet. */
  mobile?: boolean
}

export const ChatInputSettings = memo(function ChatInputSettings({
  accountPicker,
  instanceId,
  agentKind = DEFAULT_AGENT_KIND,
  onAgentKindChange,
  accountAgentKind,
  selectedModel,
  onModelChange,
  selectedEffort,
  onEffortChange,
  contextWindowTokens,
  onContextWindowTokensChange,
  fastModeEnabled,
  onFastModeEnabledChange,
  isNewSession,
  worktreeEnabled,
  onWorktreeEnabledChange,
  ultracodeEnabled,
  onUltracodeEnabledChange,
  onApplySettings,
  activeModelId,
  mcpServers,
  selectedMcpServers,
  onToggleMcpServer,
  onSetMcpServers,
  onRefreshMcpServers,
  mcpLoading,
  onMcpAuth,
  permissionMode,
  onPermissionModeChange,
  mobileExtra,
  trailingExtra,
  mobile = false,
}: ChatInputSettingsProps) {
  const [mobileOpen, setMobileOpen] = useState(false)

  /** Apply a setting change and auto-apply to the active session if applicable. */
  const changeAndApply = useCallback((apply: () => void) => {
    apply()
    if (!isNewSession && onApplySettings) {
      setTimeout(() => onApplySettings(), 0)
    }
  }, [isNewSession, onApplySettings])
  const fullAccess = useFullAccessConfirmation(onPermissionModeChange, changeAndApply)

  const handleModelChange = useCallback(
    (model: string) => changeAndApply(() => onModelChange(model)),
    [onModelChange, changeAndApply],
  )

  const handleEffortChange = useCallback(
    (effort: string) => changeAndApply(() => onEffortChange(effort)),
    [onEffortChange, changeAndApply],
  )

  const {
    options: catalogOptions,
    effortOptions,
    fastTier,
    autoPermissionMode: autoModeAvailable,
    normalizeEffort,
  } = useModelCapabilities(agentKind, selectedModel, instanceId)

  // Claude and Codex model families are distinguishable by id. Copilot offers
  // models from several families, so its active model always belongs here.
  const activeModelIsCodex = activeModelId?.toLowerCase().startsWith("gpt-") ?? false
  const activeModelMatchesProvider = agentKind === "copilot"
    || activeModelIsCodex === (agentKind === "codex")
  const sessionModelId = activeModelId && activeModelMatchesProvider
    ? activeModelId
    : undefined
  // What "Default" means right now: the active session's model when there is
  // one, otherwise whatever the catalog says its default resolves to. Both
  // come straight from the provider CLI — never a hardcoded model name.
  const resolvedDefaultName = sessionModelId
    ? friendlyModelName(sessionModelId, catalogOptions)
    : resolveDefaultModelName(catalogOptions)
  const modelOptions: readonly SettingOption[] = catalogOptions.map((option) => {
    const description = [option.description, option.availabilityMessage].filter(Boolean).join(" · ") || undefined
    return option.value === ""
      ? { ...option, description, label: resolvedDefaultName, menuLabel: option.label }
      : { ...option, description }
  })
  const commonSettingsProps: CommonSettingsControlProps = {
    agentKind,
    onAgentKindChange,
    accountAgentKind,
    selectedModel,
    resolvedDefaultName,
    modelOptions,
    onModelChange: handleModelChange,
    selectedEffort: normalizeEffort(selectedEffort),
    effortOptions,
    onEffortChange: handleEffortChange,
    contextWindowTokens,
    onContextWindowTokensChange,
    fastTier,
    fastModeEnabled,
    onFastModeEnabledChange,
    isNewSession,
    worktreeEnabled,
    onWorktreeEnabledChange,
    ultracodeEnabled,
    onUltracodeEnabledChange,
    autoModeAvailable,
    permissionMode,
    onPermissionModeChange: fullAccess.change,
    mcpServers,
    selectedMcpServers,
    onToggleMcpServer,
    onSetMcpServers,
    onRefreshMcpServers,
    mcpLoading,
    onMcpAuth,
    changeAndApply,
  }

  if (mobile) {
    return (
      <>
        <MobileChatInputSettings
          {...commonSettingsProps}
          open={mobileOpen}
          onOpenChange={setMobileOpen}
          catalogOptions={catalogOptions}
          accountPicker={accountPicker}
          mobileExtra={mobileExtra}
        />
        {fullAccess.dialog}
      </>
    )
  }

  return (
    <>
      <DesktopChatInputSettings {...commonSettingsProps} trailingExtra={<>{accountPicker}{trailingExtra}</>} />
      {fullAccess.dialog}
    </>
  )
})
