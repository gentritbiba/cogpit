// @vitest-environment node
import { describe, it, expect } from "vitest"
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk"

import { mapClaudeModels } from "../../agents/claudeModels"
import { mapCodexModels, type CodexModel } from "../../agents/codexModels"
import { mapCopilotModels } from "../../agents/copilotModels"

describe("mapClaudeModels", () => {
  const sdkModels: ModelInfo[] = [
    {
      value: "default",
      resolvedModel: "claude-sonnet-5",
      displayName: "Default (recommended)",
      description: "Sonnet 5 · Org default",
    },
    {
      value: "claude-fable-5[1m]",
      resolvedModel: "claude-fable-5",
      displayName: "Fable",
      description: "Fable 5 · Most capable for your hardest tasks",
    },
    { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Sonnet 5 · Efficient" },
    { value: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest" },
  ]

  it("maps the SDK 'default' pseudo-model to the empty value, keeping the CLI's own label and resolution", () => {
    const options = mapClaudeModels(sdkModels)!
    expect(options[0]).toEqual({
      value: "",
      label: "Default (recommended)",
      description: "Sonnet 5 · Org default",
      resolvedModel: "claude-sonnet-5",
      isDefault: true,
    })
  })

  it("passes the SDK rows through verbatim without inventing entries", () => {
    const options = mapClaudeModels(sdkModels)!
    expect(options).toContainEqual({
      value: "claude-fable-5[1m]",
      label: "Fable",
      description: "Fable 5 · Most capable for your hardest tasks",
      resolvedModel: "claude-fable-5",
    })
    expect(options.map((o) => o.value)).toEqual(["", "claude-fable-5[1m]", "sonnet", "haiku"])
  })

  it("tells same-labelled rows apart by version, newest first", () => {
    // Enterprise orgs expose both Fable generations under the label "Fable",
    // and the CLI describes the 5.1 row as "Fable 5" too.
    const options = mapClaudeModels([
      sdkModels[0],
      {
        value: "claude-fable-5[1m]",
        resolvedModel: "claude-fable-5",
        displayName: "Fable",
        description: "Fable 5 · Most capable for your hardest tasks",
      },
      {
        value: "claude-fable-5-1[1m]",
        resolvedModel: "claude-fable-5-1",
        displayName: "Fable",
        description: "Fable 5 · Most capable for your hardest tasks",
      },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Sonnet 5 · Efficient" },
    ])!
    expect(options.map((o) => [o.value, o.label])).toEqual([
      ["", "Default (recommended)"],
      ["claude-fable-5-1[1m]", "Fable 5.1"],
      ["claude-fable-5[1m]", "Fable 5"],
      ["sonnet", "Sonnet"],
    ])
  })

  it("preserves Claude capability flags for effort, Fast, and Auto controls", () => {
    const options = mapClaudeModels([sdkModels[0], {
      value: "opus",
      displayName: "Opus",
      description: "Deep reasoning",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high", "xhigh", "max"],
      supportsAdaptiveThinking: true,
      supportsFastMode: true,
      supportsAutoMode: true,
    }])!

    expect(options[1]).toMatchObject({
      value: "opus",
      supportsEffort: true,
      supportsAdaptiveThinking: true,
      supportsAutoMode: true,
      supportedReasoningEfforts: [
        { value: "low", label: "Light" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra High" },
        { value: "max", label: "Max" },
      ],
      serviceTiers: [{ value: "fast", label: "Fast" }],
    })
  })

  it("returns null for empty or useless input", () => {
    expect(mapClaudeModels([])).toBeNull()
    expect(mapClaudeModels(undefined as unknown as ModelInfo[])).toBeNull()
    // A catalog containing only the default pseudo-model gives us no real choice.
    expect(mapClaudeModels([sdkModels[0]])).toBeNull()
  })

  it("skips malformed entries", () => {
    const options = mapClaudeModels([
      { value: "", displayName: "" } as ModelInfo,
      ...sdkModels,
    ])!
    expect(options.map((o) => o.value)).toEqual(["", "claude-fable-5[1m]", "sonnet", "haiku"])
  })
})

describe("mapCodexModels", () => {
  const codexModels: CodexModel[] = [
    {
      id: "gpt-5.6-terra",
      model: "gpt-5.6-terra",
      displayName: "GPT-5.6-Terra",
      description: "Balanced agentic coding model.",
      hidden: false,
      isDefault: false,
    },
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      description: "Latest frontier agentic coding model.",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium", description: "Balanced" },
        { reasoningEffort: "ultra", description: "Automatic task delegation" },
      ],
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      availabilityNux: { message: "Our most capable model yet." },
    },
    {
      id: "gpt-secret",
      model: "gpt-secret",
      displayName: "Secret",
      hidden: true,
      isDefault: false,
    },
    {
      id: "gpt-5.3-codex-spark",
      model: "gpt-5.3-codex-spark",
      displayName: "GPT-5.3-Codex-Spark",
      description: "Ultra-fast coding model.",
      hidden: false,
      isDefault: false,
    },
  ]

  it("prepends an empty Default option and puts the default model first", () => {
    const options = mapCodexModels(codexModels)!
    expect(options[0]).toMatchObject({
      value: "",
      label: "Default",
      resolvedModel: "gpt-5.6-sol",
      isDefault: true,
      defaultReasoningEffort: "medium",
    })
    expect(options[1].value).toBe("gpt-5.6-sol")
  })

  it("preserves model capabilities for capability-driven controls", () => {
    const sol = mapCodexModels(codexModels)!.find((option) => option.value === "gpt-5.6-sol")!
    expect(sol.supportedReasoningEfforts).toEqual([
      { value: "medium", label: "Medium", description: "Balanced" },
      { value: "ultra", label: "Ultra", description: "Automatic task delegation" },
    ])
    expect(sol.inputModalities).toEqual(["text", "image"])
    expect(sol.supportsPersonality).toBe(false)
    expect(sol.serviceTiers).toEqual([
      { value: "priority", label: "Fast", description: "1.5x speed" },
    ])
    expect(sol.availabilityMessage).toBe("Our most capable model yet.")
  })

  it("keeps the persistent effort and every service tier", () => {
    const options = mapCodexModels([{
      id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "persistent", description: "Keep working on long-running tasks" }],
      serviceTiers: [{ id: "ultrafast", name: "Ultrafast" }, { id: "priority", name: "Fast" }],
    }])!
    expect(options[0].supportedReasoningEfforts).toEqual([{ value: "persistent", label: "Persistent", description: "Keep working on long-running tasks" }])
    expect(options[0].serviceTiers?.map(({ value }) => value)).toEqual(["ultrafast", "priority"])
  })

  it("filters hidden models", () => {
    const options = mapCodexModels(codexModels)!
    expect(options.some((o) => o.value === "gpt-secret")).toBe(false)
  })

  it("converts dashed display names to spaced labels", () => {
    const options = mapCodexModels(codexModels)!
    expect(options.find((o) => o.value === "gpt-5.6-sol")?.label).toBe("GPT-5.6 Sol")
    expect(options.find((o) => o.value === "gpt-5.3-codex-spark")?.label).toBe("GPT-5.3 Codex Spark")
  })

  it("returns null when nothing is visible", () => {
    expect(mapCodexModels([])).toBeNull()
    expect(mapCodexModels([codexModels[2]])).toBeNull()
  })
})

describe("mapCopilotModels", () => {
  it("maps the live multi-provider catalog and its capabilities", () => {
    const options = mapCopilotModels([
      {
        id: "auto",
        name: "Auto",
        capabilities: { supports: { vision: true, reasoningEffort: true } },
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      },
      {
        id: "claude-sonnet-4.6",
        name: "Claude Sonnet 4.6",
        capabilities: { supports: { vision: false } },
      },
    ])!

    expect(options[0]).toMatchObject({
      value: "",
      label: "Default",
      resolvedModel: "auto",
      isDefault: true,
      defaultReasoningEffort: "high",
      inputModalities: ["text", "image"],
    })
    expect(options[1]).toMatchObject({
      value: "auto",
      supportsEffort: true,
      supportedReasoningEfforts: [
        { value: "low", label: "Light" },
        { value: "high", label: "High" },
      ],
    })
    expect(options[2]).toMatchObject({
      value: "claude-sonnet-4.6",
      inputModalities: ["text"],
    })
  })

  it("returns null for an empty or malformed catalog", () => {
    expect(mapCopilotModels([])).toBeNull()
    expect(mapCopilotModels([{ id: "", name: "broken" }])).toBeNull()
  })

  it("omits models disabled by Copilot policy", () => {
    const options = mapCopilotModels([
      { id: "auto", name: "Auto" },
      { id: "blocked", name: "Blocked", policy: { state: "disabled" } },
    ])!

    expect(options.map((option) => option.value)).toEqual(["", "auto"])
  })
})
