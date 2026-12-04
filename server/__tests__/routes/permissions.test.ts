// @vitest-environment node
import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Mock } from "vitest"
import type { Middleware, UseFn } from "../../helpers"
import type { CopilotPendingExitPlan, CopilotExitPlanResponse } from "../../agents/copilotTransport"
import type { AgentKind } from "../../../shared/session/agent-descriptors"
import {
  AgentRuntimeError,
  type AgentRuntime,
  type ApprovalDecision,
  type PendingApproval,
} from "../../agents/runtimeTypes"

/**
 * `/api/permissions` over the runtime registry.
 *
 * Requests come from the runtime that actually holds the session. The old code
 * walked a fixed agent precedence and took whichever answered first with a
 * non-empty list, so a live session with nothing pending handed its id to the
 * next agent in line — which is the collision these cases pin shut. The
 * normalisers and decision codecs are asserted in agents/approvals.test.ts.
 */

const { mockPersistentSessions } = vi.hoisted(() => ({
  mockPersistentSessions: new Map<string, unknown>(),
}))

vi.mock("../../processRegistry", () => ({
  persistentSessions: mockPersistentSessions,
  activeProcesses: new Map(),
}))

import {
  registerPermissionRoutes,
  type PermissionRuntimes,
} from "../../routes/permissions"
import type { IncomingMessage } from "node:http"
import { __resetActorsForTest, actorsOf } from "../../connections/actors"
import { installConnectionsDirectory } from "../../connections/directory"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { PERSONAL_EDITION } from "../../edition"
import { syntheticRequest } from "../../lib/syntheticRequest"
import { markShareGuestRequest } from "../../share/requestGuest"

interface CopilotPlanClient {
  getPendingExitPlans(sessionId?: string): CopilotPendingExitPlan[]
  answerExitPlan(sessionId: string, requestId: string, response: CopilotExitPlanResponse): void
}

interface FakeResponse {
  statusCode: number
  setHeader: Mock<(name: string, value: string) => void>
  end: Mock<(value?: string) => void>
  json: () => unknown
}

function pendingApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    sessionId: "session-1",
    requestId: "r1",
    toolName: "Bash",
    input: { command: "bun test" },
    toolUseId: "tool-1",
    title: "Run command",
    displayName: "Command execution",
    timestamp: 7,
    availableDecisions: ["allow", "allow_always", "deny"],
    ...overrides,
  }
}

type FakeRuntime = Pick<
  AgentRuntime,
  "kind" | "listPendingApprovals" | "respondToApproval" | "respondToAllApprovals"
> & Pick<AgentRuntime, "listPendingPlans" | "respondToPlan">

function fakeRuntime(kind: AgentKind, pending: PendingApproval[] = []): FakeRuntime {
  return {
    kind,
    listPendingApprovals: vi.fn((sessionId?: string) =>
      sessionId === undefined
        ? pending
        : pending.filter((item) => item.sessionId === sessionId),
    ),
    respondToApproval: vi.fn(async () => true),
    respondToAllApprovals: vi.fn(async () => pending.map(({ requestId, toolUseId, toolName }) => ({ requestId, toolUseId, toolName }))),
  }
}

/** A registry whose owner lookup is the runtime that has the session listed. */
function registryOf(runtimes: FakeRuntime[]): PermissionRuntimes {
  return {
    allRuntimes: () => runtimes as unknown as AgentRuntime[],
    runtimeForSession: (sessionId) =>
      (runtimes.find((runtime) =>
        runtime.listPendingApprovals(sessionId).length > 0 || Boolean(runtime.listPendingPlans?.(sessionId).length),
      ) ?? null) as AgentRuntime | null,
  }
}

function planClient(plans: CopilotPendingExitPlan[] = []): CopilotPlanClient {
  return {
    getPendingExitPlans: vi.fn((sessionId?: string) =>
      sessionId === undefined
        ? plans
        : plans.filter((item) => item.sessionId === sessionId),
    ),
    answerExitPlan: vi.fn(),
  }
}

function register(
  runtimes: PermissionRuntimes,
  copilot: CopilotPlanClient = planClient(),
): Middleware {
  let handler: Middleware | undefined
  const use: UseFn = (_path, registered) => { handler = registered }
  const lookup = (runtime: AgentRuntime | null) => {
    if (runtime && !runtime.listPendingPlans) {
      runtime.listPendingPlans = copilot.getPendingExitPlans
      runtime.respondToPlan = async (id, requestId, response) => { copilot.answerExitPlan(id, requestId, response); return true }
    }
    return runtime
  }
  for (const runtime of runtimes.allRuntimes()) lookup(runtime)
  registerPermissionRoutes(use, {
    allRuntimes: () => runtimes.allRuntimes().map((runtime) => lookup(runtime)!),
    runtimeForSession: (id) => lookup(runtimes.runtimeForSession(id)),
  })
  if (!handler) throw new Error("Permission route was not registered")
  return handler
}

async function invoke(
  handler: Middleware,
  options: { method: string; url: string; body?: unknown; guestOf?: string },
): Promise<{ response: FakeResponse; next: ReturnType<typeof vi.fn> }> {
  const req = new EventEmitter() as EventEmitter & { method: string; url: string }
  req.method = options.method
  req.url = options.url
  if (options.guestOf) markShareGuestRequest(req as unknown as IncomingMessage, options.guestOf)
  let payload = ""
  const response: FakeResponse = {
    statusCode: 200,
    setHeader: vi.fn(),
    end: vi.fn((value?: string) => { payload = value ?? "" }),
    json: () => JSON.parse(payload) as unknown,
  }
  const next = vi.fn()
  handler(
    req as unknown as Parameters<Middleware>[0],
    response as unknown as Parameters<Middleware>[1],
    next,
  )
  if (options.body !== undefined) req.emit("data", JSON.stringify(options.body))
  req.emit("end")
  await vi.waitFor(() => {
    expect(response.end.mock.calls.length + next.mock.calls.length).toBeGreaterThan(0)
  })
  return { response, next }
}

beforeEach(() => {
  mockPersistentSessions.clear()
})

describe("GET /api/permissions/:sessionId", () => {
  it.each<AgentKind>(["claude", "codex", "copilot"])(
    "lists what the %s runtime holds for the session",
    async (kind) => {
      const owned = pendingApproval({ sessionId: "session-1", requestId: `${kind}-1` })
      const runtimes = [
        fakeRuntime("claude", kind === "claude" ? [owned] : []),
        fakeRuntime("codex", kind === "codex" ? [owned] : []),
        fakeRuntime("copilot", kind === "copilot" ? [owned] : []),
      ]

      const { response } = await invoke(register(registryOf(runtimes)), {
        method: "GET",
        url: "/session-1",
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ permissions: [owned], plan: null })
    },
  )

  it("does not hand a live session's id to the next agent in line", async () => {
    // The old precedence walk returned the first non-empty list, so a Claude
    // session with nothing pending was answered from Codex's registry.
    const claude = fakeRuntime("claude")
    const codex = fakeRuntime("codex", [pendingApproval({ sessionId: "session-1" })])
    const runtimes: PermissionRuntimes = {
      allRuntimes: () => [claude, codex] as unknown as AgentRuntime[],
      runtimeForSession: () => claude as unknown as AgentRuntime,
    }

    const { response } = await invoke(register(runtimes), {
      method: "GET",
      url: "/session-1",
    })

    expect(response.json()).toEqual({ permissions: [], plan: null })
    expect(codex.listPendingApprovals).not.toHaveBeenCalledWith("session-1")
  })

  it("returns the session's pending exit plan alongside its permissions", async () => {
    const plan: CopilotPendingExitPlan = {
      sessionId: "copilot-1",
      requestId: "plan-1",
      summary: "Implementation plan",
      planContent: "1. Update the route",
      actions: ["interactive", "autopilot"],
      recommendedAction: "interactive",
      askedAt: 123,
    }
    const { response } = await invoke(
      register(registryOf([fakeRuntime("copilot")]), planClient([plan])),
      { method: "GET", url: "/copilot-1" },
    )

    expect(response.json()).toEqual({ permissions: [], plan })
  })
})

describe("POST /api/permissions/:sessionId/respond", () => {
  it("answers through the runtime that owns the session", async () => {
    const codex = fakeRuntime("codex", [pendingApproval({ sessionId: "thread-1" })])
    const claude = fakeRuntime("claude")

    const { response } = await invoke(register(registryOf([claude, codex])), {
      method: "POST",
      url: "/thread-1/respond",
      body: { requestId: "r1", behavior: "allow_always" },
    })

    expect(codex.respondToApproval).toHaveBeenCalledWith("thread-1", "r1", "allow_always")
    expect(claude.respondToApproval).not.toHaveBeenCalled()
    expect(response.json()).toEqual({
      success: true,
      action: "allowed",
      toolName: "Bash",
      shouldRetry: false,
    })
  })

  it("omits the retry hint for the SDK path, which never needs one", async () => {
    const claude = fakeRuntime("claude", [pendingApproval({ sessionId: "sdk-1", toolName: "Read" })])

    const { response } = await invoke(register(registryOf([claude])), {
      method: "POST",
      url: "/sdk-1/respond",
      body: { requestId: "r1", behavior: "allow" },
    })

    expect(response.json()).toEqual({ success: true, action: "allowed", toolName: "Read" })
  })

  it("reports a request that resolved before the answer arrived", async () => {
    const runtime = fakeRuntime("codex", [pendingApproval({ sessionId: "thread-1" })])
    vi.mocked(runtime.respondToApproval).mockResolvedValue(false)

    const { response } = await invoke(register(registryOf([runtime])), {
      method: "POST",
      url: "/thread-1/respond",
      body: { requestId: "r1", behavior: "allow" },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({
      error: "Permission request not found or already resolved",
    })
  })

  it("passes the runtime's own status and code straight through", async () => {
    const runtime = fakeRuntime("codex", [pendingApproval({ sessionId: "thread-1" })])
    vi.mocked(runtime.respondToApproval).mockRejectedValue(
      new AgentRuntimeError(400, "CODEX_APPROVAL_DECISION_UNAVAILABLE", "not available", {
        requestId: "r1",
        availableDecisions: ["allow", "deny"],
      }),
    )

    const { response } = await invoke(register(registryOf([runtime])), {
      method: "POST",
      url: "/thread-1/respond",
      body: { requestId: "r1", behavior: "allow_always" },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: "not available",
      code: "CODEX_APPROVAL_DECISION_UNAVAILABLE",
      requestId: "r1",
      availableDecisions: ["allow", "deny"],
    })
  })

  it("returns 404 for a session no runtime holds", async () => {
    const { response } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "POST",
      url: "/ghost/respond",
      body: { requestId: "r1", behavior: "allow" },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: "Session not found" })
  })

  it.each<[string, unknown]>([
    ["requestId is missing", { behavior: "allow" }],
    ["behavior is not a decision", { requestId: "r1", behavior: "maybe" }],
  ])("returns 400 when %s", async (_label, body) => {
    const { response } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "POST",
      url: "/session-1/respond",
      body,
    })
    expect(response.statusCode).toBe(400)
  })
})

describe("POST /api/permissions/:sessionId/respond-all", () => {
  it("delegates the whole batch to the owning runtime, counting each request it answered", async () => {
    const runtime = fakeRuntime("codex", [
      pendingApproval({ sessionId: "thread-1" }),
      pendingApproval({ sessionId: "thread-1", requestId: "r2", toolName: "Write" }),
      pendingApproval({ sessionId: "thread-1", requestId: "r3", toolName: "Write" }),
    ])

    const { response } = await invoke(register(registryOf([runtime])), {
      method: "POST",
      url: "/thread-1/respond-all",
      body: { behavior: "deny" },
    })

    expect(runtime.respondToAllApprovals).toHaveBeenCalledWith("thread-1", "deny")
    expect(response.json()).toEqual({
      success: true,
      action: "denied",
      count: 3,
      toolNames: ["Bash", "Write"],
      shouldRetry: false,
    })
  })

  it("surfaces a refused batch rather than answering part of it", async () => {
    const runtime = fakeRuntime("copilot", [pendingApproval({ sessionId: "copilot-1" })])
    vi.mocked(runtime.respondToAllApprovals).mockRejectedValue(
      new AgentRuntimeError(400, "COPILOT_PERMISSION_DECISION_UNAVAILABLE", "not available", {
        requestId: "r1",
        availableDecisions: ["allow", "deny"],
      }),
    )

    const { response } = await invoke(register(registryOf([runtime])), {
      method: "POST",
      url: "/copilot-1/respond-all",
      body: { behavior: "allow_always" },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      code: "COPILOT_PERMISSION_DECISION_UNAVAILABLE",
      requestId: "r1",
    })
  })

  it("returns 400 for an unknown behavior", async () => {
    const { response } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "POST",
      url: "/session-1/respond-all",
      body: { behavior: "sometimes" },
    })
    expect(response.statusCode).toBe(400)
  })
})

describe("GET /api/permissions — cross-session listing", () => {
  it("groups pending requests from every runtime by session", async () => {
    // Mission Control renders cards for sessions that are not open, so it needs
    // one call that covers all of them rather than a poll per session.
    const runtimes = [
      fakeRuntime("claude", [pendingApproval({ sessionId: "sdk-session" })]),
      fakeRuntime("codex", [pendingApproval({ sessionId: "codex-thread" })]),
      fakeRuntime("copilot", [pendingApproval({ sessionId: "copilot-1" })]),
    ]

    const { response } = await invoke(register(registryOf(runtimes)), {
      method: "GET",
      url: "",
    })

    expect(response.statusCode).toBe(200)
    const body = response.json() as { bySession: Record<string, unknown[]> }
    expect(Object.keys(body.bySession).sort()).toEqual([
      "codex-thread",
      "copilot-1",
      "sdk-session",
    ])
  })

  it("omits sessions with nothing pending", async () => {
    const { response } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "GET",
      url: "",
    })
    expect(response.json()).toEqual({ bySession: {}, plansBySession: {} })
  })

  it.each(["?x=1", "/?x=1"])("answers the bare path even with a query string: %s", async (url) => {
    const { response, next } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "GET",
      url,
    })
    expect(next).not.toHaveBeenCalled()
    expect(response.statusCode).toBe(200)
  })

  it("summarises requests instead of shipping the raw tool input", async () => {
    // A pending Write carries the entire file being written, and this list is
    // polled app-wide — sending it would put that payload on the wire every few
    // seconds for every client, including remote and tunnel ones.
    const wholeFile = "x".repeat(5000)
    const runtime = fakeRuntime("claude", [pendingApproval({
      sessionId: "s1",
      toolName: "Write",
      input: { file_path: "/big.ts", content: wholeFile },
      title: undefined,
      displayName: undefined,
    })])

    const { response } = await invoke(register(registryOf([runtime])), {
      method: "GET",
      url: "",
    })
    const body = response.json() as { bySession: Record<string, Record<string, unknown>[]> }

    expect(body.bySession.s1[0]).toEqual({
      sessionId: "s1",
      requestId: "r1",
      toolName: "Write",
      summary: "/big.ts",
      availableDecisions: ["allow", "allow_always", "deny"],
      timestamp: 7,
    })
    expect(JSON.stringify(body)).not.toContain(wholeFile)
  })

  it("prefers the summary a runtime supplies over the tool summary of the input", async () => {
    const runtime = fakeRuntime("codex", [pendingApproval({
      sessionId: "s1",
      toolName: "github: Create issue",
      input: { message: "Allow the tool?", arguments: { Title: "Bug" } },
      summary: 'Allow the tool? · {"Title":"Bug"}',
    })])

    const { response } = await invoke(register(registryOf([runtime])), { method: "GET", url: "" })
    const body = response.json() as { bySession: Record<string, Record<string, unknown>[]> }

    expect(body.bySession.s1[0].summary).toBe('Allow the tool? · {"Title":"Bug"}')
  })

  it("omits full plan content from the cross-session poll", async () => {
    const plan: CopilotPendingExitPlan = {
      sessionId: "copilot-1",
      requestId: "plan-1",
      summary: "Implementation plan",
      planContent: "A very large private implementation plan",
      actions: ["interactive", "autopilot"],
      recommendedAction: "interactive",
      askedAt: 123,
    }

    const { response } = await invoke(
      register(registryOf([fakeRuntime("claude")]), planClient([plan])),
      { method: "GET", url: "" },
    )

    expect(response.json()).toEqual({
      bySession: {},
      plansBySession: {
        "copilot-1": [{
          sessionId: "copilot-1",
          requestId: "plan-1",
          summary: "Implementation plan",
        }],
      },
    })
  })
})

describe("POST /api/permissions/:sessionId/plan", () => {
  const plan: CopilotPendingExitPlan = {
    sessionId: "copilot-1",
    requestId: "plan-1",
    summary: "Implementation plan",
    actions: ["interactive", "autopilot"],
    recommendedAction: "interactive",
    askedAt: 123,
  }

  /** A registry whose runtime holds every session, as one holds a session waiting on its plan. */
  function holding(runtime: FakeRuntime): PermissionRuntimes {
    return {
      allRuntimes: () => [runtime] as unknown as AgentRuntime[],
      runtimeForSession: () => runtime as unknown as AgentRuntime,
    }
  }

  it("answers only the owning account when two accounts have the same plan request ID", async () => {
    const a = fakeRuntime("copilot"); const b = fakeRuntime("copilot")
    a.listPendingPlans = () => [{ ...plan, sessionId: "account-a" }]
    b.listPendingPlans = (id) => !id || id === "account-b" ? [{ ...plan, sessionId: "account-b" }] : []
    a.respondToPlan = vi.fn(async () => true)
    b.respondToPlan = vi.fn(async () => true)
    const registry = { allRuntimes: () => [a, b] as AgentRuntime[], runtimeForSession: (id: string) => id === "account-b" ? b as AgentRuntime : a as AgentRuntime }
    const { response } = await invoke(register(registry), { method: "POST", url: "/account-b/plan", body: { requestId: "plan-1", approved: true, selectedAction: "autopilot" } })
    expect(response.statusCode).toBe(200)
    expect(a.respondToPlan).not.toHaveBeenCalled()
    expect(b.respondToPlan).toHaveBeenCalledWith("account-b", "plan-1", { approved: true, selectedAction: "autopilot" })
  })

  it("answers a pending exit plan", async () => {
    const copilot = planClient([plan])
    const { response } = await invoke(register(holding(fakeRuntime("copilot")), copilot), {
      method: "POST",
      url: "/copilot-1/plan",
      body: { requestId: "plan-1", approved: true, selectedAction: "autopilot" },
    })

    expect(response.statusCode).toBe(200)
    expect(copilot.answerExitPlan).toHaveBeenCalledWith(
      "copilot-1",
      "plan-1",
      { approved: true, selectedAction: "autopilot" },
    )
  })

  it("returns 404 for a plan that is no longer pending", async () => {
    const { response } = await invoke(register(holding(fakeRuntime("copilot"))), {
      method: "POST",
      url: "/copilot-1/plan",
      body: { requestId: "plan-1", approved: true },
    })

    expect(response.statusCode).toBe(404)
  })

  it("returns 404 without answering when no runtime holds the session", async () => {
    const copilot = planClient([plan])
    const { response } = await invoke(register({ allRuntimes: () => [fakeRuntime("copilot") as AgentRuntime], runtimeForSession: () => null }, copilot), {
      method: "POST",
      url: "/copilot-1/plan",
      body: { requestId: "plan-1", approved: true },
    })

    expect(response.statusCode).toBe(404)
    expect(copilot.answerExitPlan).not.toHaveBeenCalled()
  })

  it.each<[string, unknown]>([
    ["requestId is missing", { approved: true }],
    ["approved is not a boolean", { requestId: "plan-1", approved: "yes" }],
    ["selectedAction is not a string", { requestId: "plan-1", approved: true, selectedAction: 1 }],
    ["feedback is not a string", { requestId: "plan-1", approved: true, feedback: 1 }],
  ])("returns 400 when %s", async (_label, body) => {
    const { response } = await invoke(
      register(registryOf([fakeRuntime("copilot")]), planClient([plan])),
      { method: "POST", url: "/copilot-1/plan", body },
    )
    expect(response.statusCode).toBe(400)
  })
})

describe("unmatched requests", () => {
  it.each<ApprovalDecision[]>([[]])("delegates to next()", async () => {
    const { next } = await invoke(register(registryOf([fakeRuntime("claude")])), {
      method: "DELETE",
      url: "/session-1",
    })
    expect(next).toHaveBeenCalled()
  })
})

describe("a share guest's decision", () => {
  const owned = async (sessionId: string) => {
    const runtime = { start: async ({ onSessionId }: { onSessionId?: (id: string) => void }) => { onSessionId?.(sessionId); return { sessionId, dirName: "-d" } } } as unknown as AgentRuntime
    await PERSONAL_EDITION.turns.start(syntheticRequest(), 0, runtime, { dirName: "-d", cwd: "/w", message: "Go" })
  }
  beforeEach(() => installConnectionsDirectory(PERSONAL_CONNECTIONS))
  afterEach(() => {
    __resetActorsForTest()
    installConnectionsDirectory(null)
  })

  it.each([
    ["/thread-1/respond", { requestId: "r1", behavior: "allow" }, "respondToApproval"],
    ["/thread-1/respond-all", { behavior: "deny" }, "respondToAllApprovals"],
  ] as const)("on %s counts them in the owner's turn before the agent hears it", async (url, body, method) => {
    await owned("thread-1")
    expect(await actorsOf("thread-1")).toMatchObject({ who: "people" })
    const runtime = fakeRuntime("codex", [pendingApproval({ sessionId: "thread-1" })])
    let heard: unknown
    vi.mocked(runtime[method]).mockImplementation(async () => {
      heard = await actorsOf("thread-1")
      return (method === "respondToApproval" ? true : []) as never
    })
    await invoke(register(registryOf([runtime])), { method: "POST", url, body, guestOf: "thread-1" })
    expect(heard).toEqual({ who: "guest" })
  })

  it("leaves the turn as it was when the agent no longer waited for it", async () => {
    await owned("thread-1")
    const runtime = fakeRuntime("codex", [pendingApproval({ sessionId: "thread-1" })])
    vi.mocked(runtime.respondToApproval).mockResolvedValue(false)
    const { response } = await invoke(register(registryOf([runtime])), { method: "POST", url: "/thread-1/respond", body: { requestId: "r1", behavior: "allow" }, guestOf: "thread-1" })
    expect(response.statusCode).toBe(404)
    expect(await actorsOf("thread-1")).toMatchObject({ who: "people" })
  })
})
