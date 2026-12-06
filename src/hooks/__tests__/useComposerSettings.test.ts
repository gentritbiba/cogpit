import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionSource } from "@/lib/sessionSource"
import type { AgentKind } from "@/lib/agents"
import type { ModelOption } from "@/lib/utils"

const modelOptions: Record<AgentKind, ModelOption[]> = {
  acp: [{ value: "", label: "Provider default" }],
  antigravity: [{ value: "", label: "Default" }],
  claude: [
    { value: "", label: "Default" },
    { value: "opus", label: "Opus" },
    { value: "haiku", label: "Haiku" },
  ],
  codex: [
    { value: "", label: "Default" },
    {
      value: "gpt-5.6-sol",
      label: "GPT-5.6 Sol",
      defaultReasoningEffort: "medium",
      serviceTiers: [{ value: "priority", label: "Fast" }],
    },
  ],
  copilot: [
    { value: "", label: "Default" },
    { value: "claude-sonnet-4.6", label: "Claude Sonnet 4.6" },
  ],
}

vi.mock("@/hooks/useModelOptions", () => ({
  useModelOptions: (agentKind: AgentKind) => modelOptions[agentKind],
}))

import { useComposerSettings } from "@/hooks/useComposerSettings"
import { type SessionView, computeSessionDigest, EMPTY_SESSION_DIGEST } from "../../../shared/session/sessionDigest"

const sessionSource: SessionSource = {
  dirName: "-repo",
  fileName: "session.jsonl",
  watchOffset: 0, loadId: 1,
}

function makeSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    sessionId: "session-id",
    version: "1",
    gitBranch: "main",
    cwd: "/repo",
    slug: "session",
    name: "Session",
    model: "opus",
    turns: [],
    stats: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      toolCallCounts: {},
      errorCount: 0,
      totalDurationMs: 0,
      turnCount: 0,
    },
    digest: EMPTY_SESSION_DIGEST,
    agentKind: "claude",
    ...overrides,
  }
}

function renderSettings(initial: {
  agentKind?: AgentKind
  session?: SessionView | null
  source?: SessionSource | null
  pendingDirName?: string | null
  isLive?: boolean
} = {}) {
  return renderHook(
    (props: typeof initial) => useComposerSettings({
      agentKind: props.agentKind,
      sessionModel: props.session?.model,
      modelFallback: props.session?.digest.modelFallback ?? null,
      sessionSource: props.source ?? null,
      pendingDirName: props.pendingDirName ?? null,
      isLive: props.isLive ?? false,
    }),
    { initialProps: initial },
  )
}

describe("useComposerSettings", () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("keeps the draft limit when creation finishes and resets it for another session", () => {
    const { result, rerender } = renderSettings({ agentKind: "codex" })
    expect(result.current.contextWindowAvailable).toBe(true)
    act(() => result.current.setContextWindowTokens(1000000))
    rerender({ agentKind: "codex", source: sessionSource })
    expect(result.current.contextWindowTokens).toBe(1000000)
    rerender({ agentKind: "codex", source: { ...sessionSource, fileName: "other.jsonl" } })
    expect(result.current.contextWindowTokens).toBeNull()
    act(() => result.current.setContextWindowTokens(200000))
    rerender({ agentKind: "codex", source: null, pendingDirName: "new-project" })
    expect(result.current.contextWindowTokens).toBeNull()
    rerender({ agentKind: "claude" })
    expect(result.current.contextWindowAvailable).toBe(false)
  })

  it("derives provider capabilities and keeps the chosen effort under ultracode", () => {
    const { result } = renderSettings({ agentKind: "claude", session: makeSession() })

    expect(result.current.selectedModel).toBe("")
    expect(result.current.effectiveEffort).toBe("high")
    expect(result.current.ultracodeAvailable).toBe(true)
    expect(result.current.fastModeAvailable).toBe(false)
    expect(result.current.imageInputAvailable).toBe(true)

    act(() => result.current.setUltracodeEnabled(true))
    expect(result.current.ultracodeActive).toBe(true)
    expect(result.current.effectiveEffort).toBe("high")
  })

  it("turns ultracode off when another session is opened", async () => {
    const { result, rerender } = renderSettings({ agentKind: "claude", source: sessionSource })

    act(() => result.current.setUltracodeEnabled(true))
    expect(result.current.ultracodeEnabled).toBe(true)

    rerender({
      agentKind: "claude",
      source: { ...sessionSource, fileName: "other-session.jsonl" },
    })
    await waitFor(() => expect(result.current.ultracodeEnabled).toBe(false))
  })

  it("turns ultracode off when a new-session composer is opened", async () => {
    const { result, rerender } = renderSettings({ agentKind: "claude", source: sessionSource })

    act(() => result.current.setUltracodeEnabled(true))
    rerender({ agentKind: "claude", source: null, pendingDirName: "-repo" })

    await waitFor(() => expect(result.current.ultracodeEnabled).toBe(false))
  })

  it("keeps ultracode when the composed session becomes a real session", async () => {
    const { result, rerender } = renderSettings({
      agentKind: "claude",
      source: null,
      pendingDirName: "-repo",
    })

    act(() => result.current.setUltracodeEnabled(true))
    rerender({ agentKind: "claude", source: sessionSource })

    await waitFor(() => expect(result.current.ultracodeActive).toBe(true))
  })

  it("exposes Codex fast mode but never enables Claude-only ultracode", () => {
    const { result } = renderSettings({ agentKind: "codex" })

    act(() => {
      result.current.setSelectedModel("gpt-5.6-sol")
      result.current.setFastModeEnabled(true)
      result.current.setUltracodeEnabled(true)
    })

    expect(result.current.effectiveEffort).toBe("medium")
    expect(result.current.fastModeAvailable).toBe(true)
    expect(result.current.fastModeActive).toBe(true)
    expect(result.current.ultracodeAvailable).toBe(false)
    expect(result.current.ultracodeActive).toBe(false)
  })

  it("clears a selected model when the active provider does not offer it", async () => {
    const { result, rerender } = renderSettings({
      agentKind: "claude",
      source: sessionSource,
    })

    act(() => result.current.setSelectedModel("opus"))
    expect(result.current.selectedModel).toBe("opus")

    rerender({ agentKind: "codex", source: sessionSource })
    await waitFor(() => expect(result.current.selectedModel).toBe(""))
  })

  it("never returns another agent's model, not even in the render where the agent changes", () => {
    const returned: Array<[AgentKind, string]> = []
    const { result, rerender } = renderHook((agentKind: AgentKind) => {
      const settings = useComposerSettings({ agentKind, sessionModel: undefined, modelFallback: null, sessionSource: null, pendingDirName: "-repo", isLive: false })
      returned.push([agentKind, settings.selectedModel])
      return settings
    }, { initialProps: "claude" as AgentKind })
    act(() => result.current.setSelectedModel("opus"))
    expect(result.current.selectedModel).toBe("opus")

    rerender("codex")

    expect(returned.filter(([kind]) => kind === "codex").map(([, model]) => model)).not.toContain("opus")
    // It was dropped, not hidden: coming back does not bring it with you.
    rerender("claude")
    expect(result.current.selectedModel).toBe("")
  })

  it("clears only the rejected Codex model and keeps its callback stable", () => {
    const { result } = renderSettings({ agentKind: "codex", source: sessionSource })
    const reject = result.current.handleModelRejected

    act(() => result.current.setSelectedModel("gpt-5.6-sol"))
    act(() => result.current.handleModelRejected("another-model"))
    expect(result.current.selectedModel).toBe("gpt-5.6-sol")

    act(() => result.current.handleModelRejected("gpt-5.6-sol"))
    expect(result.current.selectedModel).toBe("")
    expect(result.current.modelFallbackNotice).toContain("gpt-5.6-sol is unavailable")
    expect(result.current.handleModelRejected).toBe(reject)
  })

  it("reports the latest live Claude fallback once and supports dismissal", async () => {
    const session = makeSession({
      digest: computeSessionDigest([
        {
          type: "system",
          subtype: "model_refusal_fallback",
          uuid: "fallback-1",
          original_model: "Fable",
          fallback_model: "Opus",
          api_refusal_explanation: "Capacity was unavailable.",
        },
      ]),
    })
    const { result, rerender } = renderSettings({
      agentKind: "claude",
      session,
      source: sessionSource,
      isLive: true,
    })

    await waitFor(() => {
      expect(result.current.modelFallbackNotice).toBe(
        "Fable could not handle this request, so Claude continued with Opus. Capacity was unavailable.",
      )
    })

    act(() => result.current.dismissModelFallbackNotice())
    expect(result.current.modelFallbackNotice).toBeNull()

    rerender({ agentKind: "claude", session: { ...session }, source: sessionSource, isLive: true })
    expect(result.current.modelFallbackNotice).toBeNull()
  })

  it("auto-dismisses fallback notices after twelve seconds", () => {
    vi.useFakeTimers()
    const session = makeSession({
      digest: computeSessionDigest([{
        type: "system",
        subtype: "model_refusal_fallback",
        uuid: "fallback-timer",
        original_model: "Fable",
        fallback_model: "Opus",
      }]),
    })
    const { result } = renderSettings({
      agentKind: "claude",
      session,
      source: sessionSource,
      isLive: true,
    })

    expect(result.current.modelFallbackNotice).not.toBeNull()
    act(() => vi.advanceTimersByTime(12_000))
    expect(result.current.modelFallbackNotice).toBeNull()
  })
})
