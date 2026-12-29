import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/auth", () => ({
  authFetch: vi.fn(),
}))

import { authFetch } from "@/lib/auth"
import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import type { AgentKind } from "@/lib/agents"
import { NO_CAPABILITIES } from "../../../shared/contracts/identity"
import {
  mapClaudeRuntimeResponse,
  mapCodexRuntimeResponse,
  mapCopilotRuntimeResponse,
} from "../../../shared/session/agentQuota"
import { useTokenUsage } from "../useTokenUsage"

const mockedAuthFetch = vi.mocked(authFetch)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function jsonResponse(data: Record<string, unknown>): Response {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  } as Response
}

describe("mapCodexRuntimeResponse", () => {
  it("reports a weekly-only primary window under sevenDay", () => {
    const mapped = mapCodexRuntimeResponse({
      available: true,
      rateLimits: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 10_080 }, secondary: null } },
    })
    expect(mapped?.fiveHour).toBeUndefined()
    expect(mapped?.sevenDay).toEqual({ utilization: 25, label: "7-day" })
  })

  it.each([
    ["promax", "Pro 500"],
    ["prolite", "Pro 100"],
    ["team", "Business"],
    ["business", "Enterprise"],
    ["self_serve_business_prolite", "Business Premium"],
    ["self_serve_business_usage_based", "Business"],
    ["enterprise_cbp_automation", "Enterprise (Automation)"],
    ["enterprise_cbp_usage_based", "Enterprise"],
    ["sci", "Academic Researchers"],
    ["sci_plus", "Academic Researchers Plus"],
    ["some_future_plan", "some_future_plan"],
  ])("names the %s plan the way Codex does", (planType, name) => {
    const usage = mapCodexRuntimeResponse({
      available: true,
      rateLimits: { rateLimits: { planType, primary: { usedPercent: 1, windowDurationMins: 300 } } },
    })

    expect(usage?.subscriptionType).toBe(name)
  })

  it("names the ChatGPT workspace the account is signed in to", () => {
    const rateLimits = { rateLimits: { planType: "self_serve_business_usage_based", primary: { usedPercent: 1, windowDurationMins: 300 } } }
    const signedIn = (account: Record<string, unknown>) => mapCodexRuntimeResponse({ available: true, account: { account, requiresOpenaiAuth: true }, rateLimits })

    expect(signedIn({ type: "chatgpt", email: "a@example.com", planType: "self_serve_business_usage_based", workspaceName: "Acme Research" })?.workspaceName).toBe("Acme Research")
    expect(signedIn({ type: "chatgpt", email: "a@example.com", planType: "plus", workspaceName: null })?.workspaceName).toBeUndefined()
    expect(signedIn({ type: "apiKey" })?.workspaceName).toBeUndefined()
  })

  it("maps native rate-limit windows, plan, credits, and token history", () => {
    const usage = mapCodexRuntimeResponse({
      available: true,
      account: { account: { type: "chatgpt", planType: "plus" } },
      usage: { summary: { lifetimeTokens: 1_234_567 } },
      rateLimits: {
        rateLimits: {
          planType: "plus",
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          secondary: { usedPercent: 17, windowDurationMins: 10_080, resetsAt: 1_800_086_400 },
          credits: { hasCredits: true, unlimited: false, balance: "25.5" },
        },
      },
    })

    expect(usage).toMatchObject({
      subscriptionType: "Plus",
      lifetimeTokens: 1_234_567,
      creditBalance: "25.5",
      fiveHour: { utilization: 42, label: "5-hour" },
      sevenDay: { utilization: 17, label: "7-day" },
    })
    expect(usage?.fiveHour?.resetsAt).toBe("2027-01-15T08:00:00.000Z")
  })

  it("returns null when Codex is unavailable or has no usage information", () => {
    expect(mapCodexRuntimeResponse({ available: false })).toBeNull()
    expect(mapCodexRuntimeResponse({ available: true })).toBeNull()
  })
})

describe("mapClaudeRuntimeResponse", () => {
  it("maps SDK-backed plan windows and account information", () => {
    expect(mapClaudeRuntimeResponse({
      available: true,
      account: { subscriptionType: "max" },
      usage: {
        rate_limits: {
          five_hour: { utilization: 31, resets_at: "2027-01-01T00:00:00Z" },
          seven_day: { utilization: 12 },
          extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 8 },
        },
      },
    })).toMatchObject({
      subscriptionType: "max",
      fiveHour: { utilization: 31 },
      sevenDay: { utilization: 12 },
      extraUsage: { isEnabled: true, monthlyLimit: 100, usedCredits: 8 },
    })
  })

  it("keeps the credits and their currency for an account without plan windows", () => {
    expect(mapClaudeRuntimeResponse({
      available: true,
      account: {},
      usage: {
        subscription_type: null,
        rate_limits: {
          five_hour: null,
          seven_day: null,
          extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1240, utilization: 24.8, currency: "USD" },
        },
      },
    })).toEqual({
      fiveHour: undefined,
      sevenDay: undefined,
      sevenDayOpus: undefined,
      sevenDaySonnet: undefined,
      extraUsage: { isEnabled: true, monthlyLimit: 5000, usedCredits: 1240, utilization: 24.8, currency: "USD" },
      subscriptionType: undefined,
    })
  })
})

describe("mapCopilotRuntimeResponse", () => {
  it("prefers chat quota and maps remaining percentage to utilization", () => {
    expect(mapCopilotRuntimeResponse({
      available: true,
      quota: {
        quotaSnapshots: {
          chat: {
            entitlementRequests: 200,
            usedRequests: 11,
            remainingPercentage: 94.5,
            resetDate: "2026-10-01T00:00:00Z",
          },
          premium_interactions: { remainingPercentage: 20 },
        },
      },
    })).toEqual({
      fiveHour: {
        utilization: 5.5,
        resetsAt: "2026-10-01T00:00:00Z",
        label: "Chat",
      },
    })
  })

  it("falls back to premium quota and clamps malformed percentages", () => {
    expect(mapCopilotRuntimeResponse({
      available: true,
      quota: {
        quotaSnapshots: {
          chat: {},
          premium_interactions: { remainingPercentage: -20 },
        },
      },
    })?.fiveHour).toEqual({ utilization: 100, resetsAt: undefined, label: "Premium interactions" })

    expect(mapCopilotRuntimeResponse({
      available: true,
      quota: { quotaSnapshots: { chat: { remainingPercentage: 140 } } },
    })?.fiveHour?.utilization).toBe(0)
  })

  it("returns null when Copilot is unavailable or has no usable quota", () => {
    expect(mapCopilotRuntimeResponse({ available: false })).toBeNull()
    expect(mapCopilotRuntimeResponse({ available: true, quota: {} })).toBeNull()
  })
})

describe("useTokenUsage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetCapabilitiesForTest()
  })

  afterEach(() => {
    __resetCapabilitiesForTest()
    vi.restoreAllMocks()
  })

  it("does not fetch or schedule polling when provider usage is unavailable to a member", async () => {
    setMe({
      authenticated: true,
      edition: "team",
      user: { id: "member-1", username: "bob", displayName: "Bob" },
      capabilities: NO_CAPABILITIES,
    })
    const intervalSpy = vi.spyOn(globalThis, "setInterval")

    const { result } = renderHook(() => useTokenUsage("claude"))
    await act(async () => { await Promise.resolve() })
    result.current.refresh()

    expect(mockedAuthFetch).not.toHaveBeenCalled()
    expect(intervalSpy).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ usage: null, loading: false, available: false })
  })

  it("uses the selected profile and never falls back to system usage for it", async () => {
    mockedAuthFetch.mockResolvedValue(new Response(null, { status: 404 }))
    renderHook(() => useTokenUsage("claude", "work"))
    await act(async () => { await Promise.resolve() })
    expect(mockedAuthFetch).toHaveBeenCalledExactlyOnceWith("/api/claude/runtime?instanceId=work", expect.anything())
  })

  it("fetches and maps Copilot quota from its own runtime endpoint", async () => {
    mockedAuthFetch.mockResolvedValue(jsonResponse({
      available: true,
      quota: {
        quotaSnapshots: {
          chat: { remainingPercentage: 94.5 },
        },
      },
    }))
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const { result } = renderHook(() => useTokenUsage("copilot"))

    await vi.waitFor(() => {
      expect(result.current.usage).toMatchObject({
        agentKind: "copilot",
        fiveHour: { utilization: 5.5, label: "Chat" },
      })
    })

    expect(mockedAuthFetch).toHaveBeenCalledWith(
      "/api/copilot/runtime",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(intervalSpy).toHaveBeenCalled()
    expect(result.current).toMatchObject({ loading: false, available: true })
  })

  it("ignores a stale provider response after the selected agent changes", async () => {
    const claudeResponse = deferred<Response>()
    const codexResponse = deferred<Response>()

    mockedAuthFetch.mockImplementation((input) => {
      return String(input) === "/api/claude/runtime" ? claudeResponse.promise : codexResponse.promise
    })

    const { result, rerender } = renderHook(
      ({ agentKind }) => useTokenUsage(agentKind),
      { initialProps: { agentKind: "claude" as AgentKind } },
    )

    await vi.waitFor(() => {
      expect(mockedAuthFetch).toHaveBeenCalledWith(
        "/api/claude/runtime",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    })
    const claudeSignal = mockedAuthFetch.mock.calls[0][1]?.signal

    rerender({ agentKind: "codex" })

    await vi.waitFor(() => {
      expect(mockedAuthFetch).toHaveBeenCalledWith(
        "/api/codex/runtime",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    })
    expect(claudeSignal?.aborted).toBe(true)

    await act(async () => {
      codexResponse.resolve(jsonResponse({
        available: true,
        rateLimits: {
          rateLimits: {
            primary: { usedPercent: 12, windowDurationMins: 300 },
          },
        },
      }))
    })

    await vi.waitFor(() => {
      expect(result.current.usage?.agentKind).toBe("codex")
    })

    await act(async () => {
      claudeResponse.resolve(jsonResponse({
        available: true,
        usage: { rate_limits: { five_hour: { utilization: 99 } } },
      }))
      await Promise.resolve()
    })

    expect(result.current.usage?.agentKind).toBe("codex")
    expect(result.current.usage?.fiveHour?.utilization).toBe(12)
  })

  it("shows nothing for an account when an older server answers for the system login", async () => {
    const answer = { available: true, usage: { rate_limits: { five_hour: { utilization: 99 } } } }
    mockedAuthFetch.mockResolvedValue(jsonResponse(answer))
    const old = renderHook(() => useTokenUsage("claude", "work"))
    await vi.waitFor(() => expect(old.result.current.loading).toBe(false))
    expect(old.result.current.usage).toBeNull()
    old.unmount()

    mockedAuthFetch.mockResolvedValue(jsonResponse({ ...answer, instanceId: "work" }))
    const current = renderHook(() => useTokenUsage("claude", "work"))
    await vi.waitFor(() => expect(current.result.current.usage?.fiveHour?.utilization).toBe(99))
  })
})
