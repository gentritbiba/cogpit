// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

const mockSdkSessions = new Map<string, unknown>()
const mockResolveElicitation = vi.fn()
const mockResolveUserDialog = vi.fn()
const mockGetSDKElicitations = vi.fn((..._args: unknown[]): unknown[] => [])
const mockGetSDKUserDialogs = vi.fn((..._args: unknown[]): unknown[] => [])
const mockListAgentPromptSessionIds = vi.fn((): string[] => [])

vi.mock("../../sdk-session", async (importOriginal) => ({
  // The route's content validator is the real one; everything the route reaches
  // into the live session for is stubbed.
  ...await importOriginal<typeof import("../../sdk-session")>(),
  get sdkSessions() { return mockSdkSessions },
  resolveElicitation: (...args: unknown[]) => mockResolveElicitation(...args),
  resolveUserDialog: (...args: unknown[]) => mockResolveUserDialog(...args),
  getSDKElicitations: (...args: unknown[]) => mockGetSDKElicitations(...args),
  getSDKUserDialogs: (...args: unknown[]) => mockGetSDKUserDialogs(...args),
  listAgentPromptSessionIds: () => mockListAgentPromptSessionIds(),
}))

const codex = vi.hoisted(() => ({
  listElicitationThreadIds: vi.fn((): string[] => []),
  listPendingElicitations: vi.fn((_threadId: string): unknown[] => []),
  respondElicitation: vi.fn(async (_requestId: unknown, _response: unknown) => {}),
  // An app-server elicitation arrives mid-turn, so its thread holds a turn.
  getActiveTurnId: (threadId: string) => (threadId.startsWith("thread-") ? "turn-1" : undefined),
  listApprovalThreadIds: (): string[] => [],
}))

vi.mock("../../agents/codexAppServer", () => ({ codexAppServer: codex }))
vi.mock("../../agents/runtimes", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agents/runtimes")>(),
  resolveSessionAgent: async () => ({ kind: "claude", filePath: null }),
}))

import { registerAgentPromptRoutes } from "../../routes/agent-prompts"
import { __resetHostPromptsForTest, listHostPrompts, raiseHostPrompt } from "../../agents/hostPrompts"
import type { IncomingMessage } from "node:http"
import type { UseFn, Middleware } from "../../helpers"
import type { AgentRuntime } from "../../agents/runtimeTypes"
import { __resetActorsForTest, actorsOf } from "../../connections/actors"
import { installConnectionsDirectory } from "../../connections/directory"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { PERSONAL_EDITION } from "../../edition"
import { syntheticRequest } from "../../lib/syntheticRequest"
import { markShareGuestRequest } from "../../share/requestGuest"

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildHandler(path: string): Middleware {
  const handlers = new Map<string, Middleware>()
  const use: UseFn = (mounted, h) => { handlers.set(mounted, h) }
  registerAgentPromptRoutes(use)
  const captured = handlers.get(path)
  if (!captured) throw new Error(`registerAgentPromptRoutes did not mount ${path}`)
  return captured
}

/** Drain the microtask queue withJsonBody parses on. */
async function drainBodyParse() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function makeReqRes(path: string, body: string) {
  const listeners: Record<string, ((chunk: string) => void)[]> = {}

  const req = {
    method: "POST",
    url: path,
    on: (event: string, cb: (chunk: string) => void) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    emit: (event: string, data?: string) => {
      for (const cb of listeners[event] ?? []) cb(data ?? "")
    },
  }

  let statusCode = 200
  let responseBody = ""
  const res = {
    get statusCode() { return statusCode },
    set statusCode(v: number) { statusCode = v },
    setHeader: vi.fn(),
    end: vi.fn((data?: string) => { responseBody = data || "" }),
    _getStatus: () => statusCode,
    _getData: () => JSON.parse(responseBody) as unknown,
  }

  const next = vi.fn()

  const simulate = async () => {
    req.emit("data", body)
    req.emit("end")
    await drainBodyParse()
  }

  return { req, res, next, simulate }
}

async function post(path: string, body: unknown, guestOf?: string) {
  const handler = buildHandler(path)
  const { req, res, next, simulate } = makeReqRes(
    path,
    typeof body === "string" ? body : JSON.stringify(body),
  )
  if (guestOf) markShareGuestRequest(req as unknown as IncomingMessage, guestOf)
  handler(req as Parameters<Middleware>[0], res as unknown as Parameters<Middleware>[1], next)
  await simulate()
  return { status: res._getStatus(), body: res._getData() as Record<string, string>, next }
}

// ── GET /api/agent-prompts ────────────────────────────────────────────────────

describe("GET /api/agent-prompts", () => {
  beforeEach(() => {
    mockGetSDKElicitations.mockReset().mockReturnValue([])
    mockGetSDKUserDialogs.mockReset().mockReturnValue([])
    mockListAgentPromptSessionIds.mockReset().mockReturnValue([])
    codex.listElicitationThreadIds.mockReset().mockReturnValue([])
    codex.listPendingElicitations.mockReset().mockReturnValue([])
  })

  async function invokeGet(): Promise<{ status: number; body: unknown }> {
    const handler = buildHandler("/api/agent-prompts")
    let status = 0
    let payload = ""
    const res = {
      setHeader: vi.fn(),
      end: vi.fn((value?: string) => { payload = value ?? "" }),
    }
    Object.defineProperty(res, "statusCode", {
      get: () => status,
      set: (v: number) => { status = v },
    })
    const next = vi.fn()
    await handler(
      { method: "GET", url: "" } as unknown as Parameters<Middleware>[0],
      res as unknown as Parameters<Middleware>[1],
      next,
    )
    return { status, body: payload ? JSON.parse(payload) : null }
  }

  it("groups parked elicitations and dialogs by session", async () => {
    mockListAgentPromptSessionIds.mockReturnValue(["s1", "s2"])
    mockGetSDKElicitations.mockImplementation((sessionId: unknown) =>
      sessionId === "s1"
        ? [{ sessionId: "s1", requestId: "req-1", serverName: "github", message: "Token?", mode: "form", askedAt: 1, fields: [] }]
        : [],
    )
    mockGetSDKUserDialogs.mockImplementation((sessionId: unknown) =>
      sessionId === "s2"
        ? [{ sessionId: "s2", requestId: "dlg-1", dialogKind: "refusal_fallback_prompt", askedAt: 2, originalModel: "a", fallbackModel: "b" }]
        : [],
    )

    const { status, body } = await invokeGet()

    expect(status).toBe(200)
    expect(body).toEqual({
      elicitationsBySession: {
        s1: [{ sessionId: "s1", requestId: "req-1", serverName: "github", message: "Token?", mode: "form", askedAt: 1, fields: [] }],
      },
      dialogsBySession: {
        s2: [{ sessionId: "s2", requestId: "dlg-1", dialogKind: "refusal_fallback_prompt", askedAt: 2, originalModel: "a", fallbackModel: "b" }],
      },
    })
  })

  it("lists an app-server elicitation under the thread that asked and its ancestors", async () => {
    const pending = {
      requestId: 7,
      threadId: "child-thread",
      turnId: "turn-1",
      requestedAt: 5,
      serverName: "tracker",
      message: "Sign in to continue",
      mode: "url",
      url: "https://tracker.example/sign-in",
      fields: [],
    }
    codex.listElicitationThreadIds.mockReturnValue(["child-thread", "root-thread"])
    codex.listPendingElicitations.mockReturnValue([pending])

    const listed = {
      requestId: "7",
      serverName: "tracker",
      message: "Sign in to continue",
      mode: "url",
      url: "https://tracker.example/sign-in",
      askedAt: 5,
      fields: [],
    }
    expect((await invokeGet()).body).toEqual({
      elicitationsBySession: {
        "child-thread": [{ sessionId: "child-thread", ...listed }],
        "root-thread": [{ sessionId: "root-thread", ...listed }],
      },
      dialogsBySession: {},
    })
  })

  it("returns empty maps when nothing is parked", async () => {
    expect((await invokeGet()).body).toEqual({ elicitationsBySession: {}, dialogsBySession: {} })
  })
})

// ── POST /api/elicitation-answer ──────────────────────────────────────────────

describe("POST /api/elicitation-answer", () => {
  beforeEach(() => {
    mockSdkSessions.clear()
    mockResolveElicitation.mockReset().mockReturnValue({ found: false })
    codex.listPendingElicitations.mockReset().mockReturnValue([])
    codex.respondElicitation.mockReset().mockResolvedValue(undefined)
  })

  it("answers an app-server elicitation by its request id", async () => {
    codex.listPendingElicitations.mockReturnValue([{ requestId: 7 }, { requestId: 8 }])

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "thread-1",
      requestId: "8",
      action: "accept",
      content: { project: "cogpit" },
    })

    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(codex.listPendingElicitations).toHaveBeenCalledWith("thread-1")
    expect(codex.respondElicitation).toHaveBeenCalledWith(8, {
      action: "accept",
      content: { project: "cogpit" },
    })
  })

  it.each(["decline", "cancel"])("passes %s through to the app-server", async (action) => {
    codex.listPendingElicitations.mockReturnValue([{ requestId: "form-1" }])

    const { status } = await post("/api/elicitation-answer", {
      sessionId: "thread-1",
      requestId: "form-1",
      action,
    })

    expect(status).toBe(200)
    expect(codex.respondElicitation).toHaveBeenCalledWith("form-1", { action })
  })

  it("does not ask the app-server about an elicitation the SDK session answered", async () => {
    mockResolveElicitation.mockReturnValue({ found: true })
    codex.listPendingElicitations.mockReturnValue([{ requestId: "req-1" }])

    await post("/api/elicitation-answer", { sessionId: "s1", requestId: "req-1", action: "decline" })

    expect(codex.respondElicitation).not.toHaveBeenCalled()
  })

  it("reports a transport that dropped the answer as a bad gateway", async () => {
    codex.listPendingElicitations.mockReturnValue([{ requestId: "form-1" }])
    codex.respondElicitation.mockRejectedValue(new Error("stdin is not writable"))

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "thread-1",
      requestId: "form-1",
      action: "decline",
    })

    expect(status).toBe(502)
    expect(body).toMatchObject({ error: "stdin is not writable", code: "CODEX_ELICITATION_FAILED" })
  })

  it("resolves an accepted form answer", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveElicitation.mockReturnValue({ found: true })

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      requestId: "req-1",
      action: "accept",
      content: { token: "abc", remember: true },
    })

    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(mockResolveElicitation).toHaveBeenCalledWith("s1", "req-1", {
      action: "accept",
      content: { token: "abc", remember: true },
    })
  })

  it("resolves a decline with no content", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveElicitation.mockReturnValue({ found: true })

    const { status } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      requestId: "req-1",
      action: "decline",
    })

    expect(status).toBe(200)
    expect(mockResolveElicitation).toHaveBeenCalledWith("s1", "req-1", { action: "decline" })
  })

  it("rejects an action the MCP result schema does not define", async () => {
    mockSdkSessions.set("s1", {})

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      requestId: "req-1",
      action: "maybe",
    })

    expect(status).toBe(400)
    expect(body.error).toContain("action")
    expect(mockResolveElicitation).not.toHaveBeenCalled()
  })

  it("rejects content that is not an object", async () => {
    mockSdkSessions.set("s1", {})

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      requestId: "req-1",
      action: "accept",
      content: ["nope"],
    })

    expect(status).toBe(400)
    expect(body.error).toContain("content")
  })

  it("returns 404 for a session no agent holds", async () => {
    const { status } = await post("/api/elicitation-answer", {
      sessionId: "gone",
      requestId: "req-1",
      action: "decline",
    })
    expect(status).toBe(404)
    expect(codex.respondElicitation).not.toHaveBeenCalled()
  })

  it("returns 404 when the elicitation is already answered", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveElicitation.mockReturnValue({ found: false })

    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      requestId: "req-1",
      action: "decline",
    })

    expect(status).toBe(404)
    expect(body.error).toMatch(/not found|already/i)
  })

  it("returns 400 when requestId is missing", async () => {
    const { status, body } = await post("/api/elicitation-answer", {
      sessionId: "s1",
      action: "decline",
    })
    expect(status).toBe(400)
    expect(body.error).toContain("requestId")
  })

  it("returns 400 for a malformed body", async () => {
    const { status, body } = await post("/api/elicitation-answer", "{nope")
    expect(status).toBe(400)
    expect(body.error).toMatch(/invalid json/i)
  })

  it("calls next() for non-POST methods", () => {
    const handler = buildHandler("/api/elicitation-answer")
    const { req, res, next } = makeReqRes("/api/elicitation-answer", "")
    ;(req as { method: string }).method = "GET"
    handler(req as Parameters<Middleware>[0], res as unknown as Parameters<Middleware>[1], next)
    expect(next).toHaveBeenCalled()
  })
})

// ── POST /api/user-dialog-answer ──────────────────────────────────────────────

describe("POST /api/user-dialog-answer", () => {
  beforeEach(() => {
    mockSdkSessions.clear()
    mockResolveUserDialog.mockReset()
  })

  it("resolves a dialog choice", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveUserDialog.mockReturnValue({ found: true })

    const { status, body } = await post("/api/user-dialog-answer", {
      sessionId: "s1",
      requestId: "dlg-1",
      choice: "retry_fallback",
    })

    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(mockResolveUserDialog).toHaveBeenCalledWith("s1", "dlg-1", "retry_fallback")
  })

  it("passes cancelled through so the CLI applies the dialog default", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveUserDialog.mockReturnValue({ found: true })

    const { status } = await post("/api/user-dialog-answer", {
      sessionId: "s1",
      requestId: "dlg-1",
      choice: "cancelled",
    })

    expect(status).toBe(200)
    expect(mockResolveUserDialog).toHaveBeenCalledWith("s1", "dlg-1", "cancelled")
  })

  it("returns 400 when choice is missing", async () => {
    const { status, body } = await post("/api/user-dialog-answer", {
      sessionId: "s1",
      requestId: "dlg-1",
    })
    expect(status).toBe(400)
    expect(body.error).toContain("choice")
  })

  it("returns 404 when the dialog is no longer parked", async () => {
    mockSdkSessions.set("s1", {})
    mockResolveUserDialog.mockReturnValue({ found: false })

    const { status } = await post("/api/user-dialog-answer", {
      sessionId: "s1",
      requestId: "dlg-1",
      choice: "edit_prompt",
    })

    expect(status).toBe(404)
  })
})

describe("prompts the server raised itself", () => {
  const prompt = { sessionId: "s1", serverName: "mail", message: "Connect mail", mode: "form" as const, fields: [], answerableBy: { allows: () => true, label: "Jamie" } }

  it("takes the answer without asking the agent", async () => {
    mockSdkSessions.set("s1", {})
    const answered = raiseHostPrompt(prompt, new AbortController().signal)
    const [{ requestId }] = listHostPrompts({} as IncomingMessage)
    const { status, body } = await post("/api/elicitation-answer", { sessionId: "s1", requestId, action: "accept" })
    expect({ status, body }).toEqual({ status: 200, body: { ok: true } })
    await expect(answered).resolves.toEqual({ action: "accept" })
    expect(mockResolveElicitation).not.toHaveBeenCalled()
  })

  it("takes the answer while no agent of the session is live", async () => {
    mockSdkSessions.clear()
    const answered = raiseHostPrompt(prompt, new AbortController().signal)
    const [{ requestId }] = listHostPrompts({} as IncomingMessage)
    expect((await post("/api/elicitation-answer", { sessionId: "s1", requestId, action: "decline" })).status).toBe(200)
    await expect(answered).resolves.toEqual({ action: "decline" })
  })

  it("refuses someone else's answer and says whose it is", async () => {
    mockSdkSessions.set("s1", {})
    void raiseHostPrompt({ ...prompt, answerableBy: { allows: () => false, label: "Jamie" } }, new AbortController().signal)
    const [{ requestId }] = listHostPrompts({} as IncomingMessage)
    const { status, body } = await post("/api/elicitation-answer", { sessionId: "s1", requestId, action: "accept" })
    expect(status).toBe(403)
    expect(body.error).toBe("Only Jamie can answer this")
    expect(listHostPrompts({} as IncomingMessage)).toHaveLength(1)
    __resetHostPromptsForTest()
  })

  it("leaves the turn as it was when the answer was not theirs to give", async () => {
    installConnectionsDirectory(PERSONAL_CONNECTIONS)
    try {
      const runtime = { start: async ({ onSessionId }: { onSessionId?: (id: string) => void }) => { onSessionId?.("s1"); return { sessionId: "s1", dirName: "-d" } } } as unknown as AgentRuntime
      await PERSONAL_EDITION.turns.start(syntheticRequest(), 0, runtime, { dirName: "-d", cwd: "/w", message: "Go" })
      mockSdkSessions.set("s1", {})
      void raiseHostPrompt({ ...prompt, answerableBy: { allows: () => false, label: "Jamie" } }, new AbortController().signal)
      const [{ requestId }] = listHostPrompts({} as IncomingMessage)
      expect((await post("/api/elicitation-answer", { sessionId: "s1", requestId, action: "accept" }, "s1")).status).toBe(403)
      expect(await actorsOf("s1")).toMatchObject({ who: "people" })
    } finally {
      __resetHostPromptsForTest()
      __resetActorsForTest()
      installConnectionsDirectory(null)
    }
  })
})
