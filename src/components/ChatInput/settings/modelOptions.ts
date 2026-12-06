import type { ModelOption } from "@/lib/utils"
import { shortenModel } from "@/lib/format"
import { descriptorFor, type AgentKind } from "@/lib/agents"
import { setUpAgents, useAgentAvailability } from "@/lib/agents/availability"
import { AGENT_OPTIONS } from "@/lib/agents/presentation"

export { AGENT_OPTIONS }

/**
 * The providers to offer: the ones set up on this machine, the selected one,
 * and one to return to under an account of its own. Until the server has
 * answered, every one a person installs.
 */
export function useProviderOptions(selected: AgentKind, account: AgentKind | null = null) {
  const availability = useAgentAvailability()
  const setUp = setUpAgents(availability)
  return AGENT_OPTIONS.filter(({ value }) => value === selected || value === account
    || (availability ? setUp.includes(value) : descriptorFor(value).cli.install !== null))
}

/** {@link useProviderOptions} for a form that also picks an account: an agent with an account of its own is offered too. */
export function useOfferedAgents(
  selected: AgentKind,
  accounts: ReadonlyArray<{ agent: AgentKind; retired?: boolean }>,
): AgentKind[] {
  const offered = useProviderOptions(selected).map((option) => option.value)
  return AGENT_OPTIONS
    .map((option) => option.value)
    .filter((kind) => offered.includes(kind) || accounts.some((account) => account.agent === kind && !account.retired))
}

/**
 * Find the catalog row a model id refers to — an exact value/alias match wins
 * over any row's resolved wire id, so an alias like "best" that resolves to
 * the same model never shadows the explicitly-selected row.
 */
function findModelOption(modelId: string, options?: readonly ModelOption[]): ModelOption | undefined {
  const rows = options?.filter((option) => option.value !== "")
  return rows?.find((option) => option.value === modelId)
    ?? rows?.find((option) => option.resolvedModel === modelId)
}

/**
 * What the provider's "Default" resolves to right now, according to the
 * catalog's own `resolvedModel` data. Plain "Default" when the catalog
 * doesn't say (e.g. offline static fallback) — never a guessed model name.
 */
export function resolveDefaultModelName(options: readonly ModelOption[]): string {
  const resolved = options.find((option) => option.value === "")?.resolvedModel
  return resolved ? friendlyModelName(resolved, options) : "Default"
}

/** Friendly model name for a model id like "claude-opus-4-6", preferring the catalog's own label. */
export function friendlyModelName(modelId: string, options?: readonly ModelOption[]): string {
  return findModelOption(modelId, options)?.label ?? shortenModel(modelId)
}
