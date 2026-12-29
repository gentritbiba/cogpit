// @vitest-environment node
import { describe, it, expect, vi } from "vitest"
import { registerAskUserRoutes, type QuestionRuntimes } from "../../routes/ask-user"
import { normalizeCopilotQuestion } from "../../agents/copilotRuntime"
import { AgentRuntimeError, type AgentRuntime } from "../../agents/runtimeTypes"
import type { CopilotPendingUserInput } from "../../agents/copilotTransport"
import { EXPECTED_ACCOUNT_HEADER } from "../../../shared/contracts/identity"
import { descriptorFor, type AgentKind } from "../../../shared/session/agent-descriptors"
import type { UseFn, Middleware } from "../../helpers"
import type { IncomingMessage } from "node:http"
import { __resetActorsForTest, actorsOf } from "../../connections/actors"
import { installConnectionsDirectory } from "../../connections/directory"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { PERSONAL_EDITION } from "../../edition"
import { syntheticRequest } from "../../lib/syntheticRequest"
import { markShareGuestRequest } from "../../share/requestGuest"

/**
 * `/api/user-questions` and `/api/ask-user-answer` over the runtime registry.
 *
 * The route used to decide "is this Copilot?" by asking whether the id was
 * absent from the Claude session map, so a Codex session took the Copilot path
 * and collected an error about a session Copilot had never opened. It now
 * resolves the session's agent first, which is what these cases pin.
 */

// ── Fakes ─────────────────────────────────────────────────────────────────────

function copilotQuestion(
  overrides: Partial<CopilotPendingUserInput> = {},
): CopilotPendingUserInput {
  return {
    sessionId: "copilot-1",
    requestId: "input-1",
    question: "Which environment?",
    choices: ["staging", "production"],
    allowFreeform: true,
    askedAt: 123,
    ...overrides,
  }
}

type FakeRuntime = Pick<AgentRuntime, "kind" | "descriptor" | "listPendingQuestions" | "answerQuestion" | "send">

function fakeRuntime(kind: AgentKind, overrides: Partial<FakeRuntime> = {}): FakeRuntime {
  return {
    kind,
    descriptor: descriptorFor(kind),
    listPendingQuestions: vi.fn(() => []),
    answerQuestion: vi.fn(async () => null),
    send: vi.fn(async () => ({ delivery: "started" as const })),
    ...overrides,
  }
}

const TAKEN_BY_TURN = { message: null }

function registryOf(
  runtimes: Partial<Record<AgentKind, FakeRuntime>>,
  owner: AgentKind = "claude",
): QuestionRuntimes {
  const table: Record<AgentKind, FakeRuntime> = {
    acp: runtimes.acp ?? fakeRuntime("acp"),
    antigravity: runtimes.antigravity ?? fakeRuntime("antigravity"),
    claude: runtimes.claude ?? fakeRuntime("claude"),
    codex: runtimes.codex ?? fakeRuntime("codex"),
    copilot: runtimes.copilot ?? fakeRuntime("copilot"),
  }
  return {
    allRuntimes: () => Object.values(table) as unknown as AgentRuntime[],
    runtimeFor: (kind) => table[kind] as unknown as AgentRuntime,
    resolveSessionAgent: async () => ({ kind: owner, filePath: null }),
  }
}

function buildHandler(path: string, runtimes: QuestionRuntimes): Middleware {
  const handlers = new Map<string, Middleware>()
  const use: UseFn = (mounted, handler) => { handlers.set(mounted, handler) }
  registerAskUserRoutes(use, runtimes)
  const captured = handlers.get(path)
  if (!captured) throw new Error(`registerAskUserRoutes did not mount ${path}`)
  return captured
}

/**
 * Drain the microtask queue that withJsonBody parses on. Deliberately not
 * setImmediate: several tests here run with fake timers, which never fire it.
 * readJsonBody settles through promises only, so yielding is enough.
 */
async function drainBodyParse() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function makeReqRes(body: string, method = "POST") {
  const listeners: Record<string, ((chunk: string) => void)[]> = {}
  const req = {
    method,
    url: "/api/ask-user-answer",
    headers: {} as Record<string, string>,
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
    _getData: () => JSON.parse(responseBody) as { error?: string; ok?: boolean; code?: string },
  }

  const next = vi.fn()
  const simulate = async () => {
    req.emit("data", body)
    req.emit("end")
    await drainBodyParse()
  }
  return { req, res, next, simulate }
}

async function post(runtimes: QuestionRuntimes, body: unknown, guestOf?: string, headers: Record<string, string> = {}, handler = buildHandler("/api/ask-user-answer", runtimes)) {
  const { req, res, next, simulate } = makeReqRes(
    typeof body === "string" ? body : JSON.stringify(body),
  )
  Object.assign(req.headers, headers)
  if (guestOf) markShareGuestRequest(req as unknown as IncomingMessage, guestOf)
  handler(
    req as Parameters<Middleware>[0],
    res as unknown as Parameters<Middleware>[1],
    next,
  )
  await simulate()
  return { res, next }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("POST /api/ask-user-answer", () => {
  it("gives a running turn a repeated answer once, though it has asked its next question", async () => {
    const answerQuestion = vi.fn(async () => TAKEN_BY_TURN)
    const runtimes = registryOf({ copilot: fakeRuntime("copilot", { answerQuestion }) }, "copilot")
    const handler = buildHandler("/api/ask-user-answer", runtimes)
    const answer = (commandId: string, answers: string) => post(runtimes, { sessionId: "s", toolUseId: "q1", answers, commandId }, undefined, {}, handler)

    for (const { res } of await Promise.all([answer("command-1", "Yes"), answer("command-1", "Yes")])) expect(res._getStatus()).toBe(200)
    expect((await answer("command-1", "Yes")).res._getData()).toEqual({ ok: true })
    expect(answerQuestion).toHaveBeenCalledTimes(1)

    expect((await answer("command-1", "No")).res._getStatus()).toBe(409)
    await answer("command-2", "Yes")
    expect(answerQuestion).toHaveBeenCalledTimes(2)
  })

  it("gives a repeated answer that never arrived before only to the question it names", async () => {
    const answerQuestion = vi.fn(async () => TAKEN_BY_TURN)
    const listPendingQuestions = vi.fn(() => [normalizeCopilotQuestion(copilotQuestion({ requestId: "q2" }))])
    const runtimes = registryOf({ copilot: fakeRuntime("copilot", { answerQuestion, listPendingQuestions }) }, "copilot")
    const repeat = (toolUseId: string) => post(runtimes, { sessionId: "copilot-1", toolUseId, answers: "Yes", commandId: `for-${toolUseId}`, repeated: true })

    expect((await repeat("q1")).res._getStatus()).toBe(404)
    expect(answerQuestion).not.toHaveBeenCalled()
    expect((await repeat("q2")).res._getStatus()).toBe(200)
    expect(answerQuestion).toHaveBeenCalledTimes(1)
  })

  it("answers nothing for another account than the one it was meant to come from", async () => {
    const runtime = fakeRuntime("claude", { answerQuestion: vi.fn(async () => TAKEN_BY_TURN) })
    const { res } = await post(registryOf({ claude: runtime }), { sessionId: "s", toolUseId: "t", answers: "Yes" }, undefined, { [EXPECTED_ACCOUNT_HEADER]: "u_alice" })
    expect(res._getStatus()).toBe(409)
    expect(res._getData()).toMatchObject({ code: "ACCOUNT_CHANGED" })
    expect(runtime.answerQuestion).not.toHaveBeenCalled()
  })

  it.each<AgentKind>(["claude", "codex", "copilot"])(
    "answers through the %s runtime that owns the session",
    async (kind) => {
      const runtime = fakeRuntime(kind, { answerQuestion: vi.fn(async () => TAKEN_BY_TURN) })
      const others = (["claude", "codex", "copilot"] as const)
        .filter((other) => other !== kind)
        .map((other) => fakeRuntime(other))

      const { res } = await post(
        registryOf(
          { [kind]: runtime, ...Object.fromEntries(others.map((r) => [r.kind, r])) },
          kind,
        ),
        { sessionId: "session-abc", toolUseId: "tu-1", answers: ["Yes", "No"] },
      )

      expect(res._getStatus()).toBe(200)
      expect(res._getData()).toEqual({ ok: true })
      expect(runtime.answerQuestion).toHaveBeenCalledWith("session-abc", "tu-1", ["Yes", "No"], undefined)
      for (const other of others) {
        expect(other.answerQuestion).not.toHaveBeenCalled()
      }
    },
  )

  it("forwards a Record<string, string> payload unchanged", async () => {
    const runtime = fakeRuntime("claude", { answerQuestion: vi.fn(async () => TAKEN_BY_TURN) })
    const { res } = await post(registryOf({ claude: runtime }), {
      sessionId: "session-abc",
      toolUseId: "tu-2",
      answers: { q1: "blue", q2: "fast" },
    })

    expect(res._getStatus()).toBe(200)
    expect(runtime.answerQuestion).toHaveBeenCalledWith(
      "session-abc",
      "tu-2",
      { q1: "blue", q2: "fast" },
      undefined,
    )
  })

  it("passes a skip or a chat reply to an agent that takes one", async () => {
    const runtime = fakeRuntime("claude", { answerQuestion: vi.fn(async () => TAKEN_BY_TURN) })
    const skipped = await post(registryOf({ claude: runtime }), { sessionId: "session-abc", toolUseId: "tu-3", answers: [], unanswered: "skipped" })
    const replied = await post(registryOf({ claude: runtime }), { sessionId: "session-abc", toolUseId: "tu-4", answers: "teal", unanswered: "replied_in_chat" })

    expect(skipped.res._getStatus()).toBe(200)
    expect(replied.res._getStatus()).toBe(200)
    expect(runtime.answerQuestion).toHaveBeenNthCalledWith(1, "session-abc", "tu-3", [], "skipped")
    expect(runtime.answerQuestion).toHaveBeenNthCalledWith(2, "session-abc", "tu-4", "teal", "replied_in_chat")
  })

  it("refuses a skip the agent cannot take, and one of an unknown kind", async () => {
    const codex = fakeRuntime("codex")
    const notSkippable = await post(registryOf({ codex }, "codex"), { sessionId: "session-abc", toolUseId: "tu-5", answers: [], unanswered: "skipped" })
    const unknown = await post(registryOf({}), { sessionId: "session-abc", toolUseId: "tu-6", answers: [], unanswered: "dismissed" })

    expect(notSkippable.res._getStatus()).toBe(400)
    expect(unknown.res._getStatus()).toBe(400)
    expect(codex.answerQuestion).not.toHaveBeenCalled()
  })

  it("delivers an answer the agent reads as its next message, with the transcript it resolved", async () => {
    const runtime = fakeRuntime("codex", {
      answerQuestion: vi.fn(async () => ({ message: { message: "staging", model: "model-x" } })),
    })
    const runtimes = { ...registryOf({ codex: runtime }), resolveSessionAgent: async () => ({ kind: "codex" as const, filePath: "/t/thread-1.jsonl" }) }

    const { res } = await post(runtimes, { sessionId: "thread-1", toolUseId: "call-q", answers: "staging" })

    expect(res._getStatus()).toBe(200)
    expect(runtime.send).toHaveBeenCalledWith("thread-1", { message: "staging", model: "model-x", filePath: "/t/thread-1.jsonl" })
  })

  it("returns 409 when the agent is too busy to take an answer sent as a message", async () => {
    const runtime = fakeRuntime("codex", {
      answerQuestion: vi.fn(async () => ({ message: { message: "staging" } })),
      send: vi.fn(async () => ({ delivery: "busy" as const })),
    })

    const { res } = await post(registryOf({ codex: runtime }, "codex"), { sessionId: "thread-1", toolUseId: "call-q", answers: "staging" })

    expect(res._getStatus()).toBe(409)
    expect(res._getData().code).toBe("CONFLICT")
  })

  it("returns 404 when the runtime has no such question", async () => {
    const { res } = await post(registryOf({}), {
      sessionId: "missing-session",
      toolUseId: "tu-1",
      answers: ["Yes"],
    })

    expect(res._getStatus()).toBe(404)
    expect(res._getData().error).toMatch(/not found/i)
  })

  it("surfaces the runtime's own status and code for a failed answer", async () => {
    const runtime = fakeRuntime("copilot", {
      answerQuestion: vi.fn(async () => {
        throw new AgentRuntimeError(502, "COPILOT_USER_INPUT_FAILED", "transport closed")
      }),
    })

    const { res } = await post(registryOf({ copilot: runtime }, "copilot"), {
      sessionId: "copilot-1",
      toolUseId: "input-1",
      answers: "staging",
    })

    expect(res._getStatus()).toBe(502)
    expect(res._getData()).toEqual({
      error: "transport closed",
      code: "COPILOT_USER_INPUT_FAILED",
    })
  })

  it.each([
    ["sessionId", { toolUseId: "tu-1", answers: ["Yes"] }],
    ["toolUseId", { sessionId: "s1", answers: ["Yes"] }],
    ["answers", { sessionId: "s1", toolUseId: "tu-1" }],
  ])("returns 400 when %s is missing", async (field, body) => {
    const { res } = await post(registryOf({}), body)
    expect(res._getStatus()).toBe(400)
    expect(res._getData().error).toContain(field)
  })

  it.each([
    ["a number", 42],
    ["a list holding more than strings", ["Yes", [["hidden"]]]],
    ["an object holding more than strings", { q1: "blue", q2: { nested: "hidden" } }],
  ])("refuses answers that are %s, which no agent reads whole", async (_label, answers) => {
    const runtime = fakeRuntime("claude", { answerQuestion: vi.fn(async () => TAKEN_BY_TURN) })
    const { res } = await post(registryOf({ claude: runtime }), { sessionId: "s1", toolUseId: "tu-1", answers })

    expect(res._getStatus()).toBe(400)
    expect(res._getData().error).toBe("answers must be a string, a list of strings or an object of strings")
    expect(runtime.answerQuestion).not.toHaveBeenCalled()
  })

  it("returns 400 for malformed JSON body", async () => {
    const { res } = await post(registryOf({}), "{invalid json")
    expect(res._getStatus()).toBe(400)
    expect(res._getData().error).toMatch(/invalid json/i)
  })

  it("calls next() for non-POST methods", async () => {
    const runtime = fakeRuntime("claude")
    const handler = buildHandler("/api/ask-user-answer", registryOf({ claude: runtime }))
    const { req, res, next } = makeReqRes("", "GET")

    handler(
      req as Parameters<Middleware>[0],
      res as unknown as Parameters<Middleware>[1],
      next,
    )

    expect(next).toHaveBeenCalled()
    expect(runtime.answerQuestion).not.toHaveBeenCalled()
  })
})

describe("GET /api/user-questions", () => {
  async function invokeGet(runtimes: QuestionRuntimes): Promise<{ status: number; body: unknown }> {
    const handler = buildHandler("/api/user-questions", runtimes)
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

  it("groups every runtime's blocked questions by session", async () => {
    // Mission Control renders cards for sessions that are not open, so it needs
    // one call covering all of them.
    const claudeQuestion = { sessionId: "s1", toolUseId: "toolu_1", askedAt: 1, questions: [] }
    const copilotPending = normalizeCopilotQuestion(copilotQuestion())

    const { status, body } = await invokeGet(registryOf({
      claude: fakeRuntime("claude", { listPendingQuestions: vi.fn(() => [claudeQuestion]) }),
      copilot: fakeRuntime("copilot", { listPendingQuestions: vi.fn(() => [copilotPending]) }),
    }))

    expect(status).toBe(200)
    expect(body).toEqual({
      bySession: { s1: [claudeQuestion], "copilot-1": [copilotPending] },
    })
  })

  it("normalizes a Copilot input request into the shared question shape", () => {
    expect(normalizeCopilotQuestion(copilotQuestion())).toEqual({
      sessionId: "copilot-1",
      toolUseId: "input-1",
      askedAt: 123,
      questions: [{
        question: "Which environment?",
        multiSelect: false,
        options: [
          { label: "staging", hasPreview: false },
          { label: "production", hasPreview: false },
        ],
      }],
    })
  })

  it("returns an empty map when no session is blocked", async () => {
    expect((await invokeGet(registryOf({}))).body).toEqual({ bySession: {} })
  })
})

describe("an answer that is not well formed", () => {
  it("is refused before it counts its sender in the turn or reaches the agent", async () => {
    installConnectionsDirectory(PERSONAL_CONNECTIONS)
    try {
      const starter = { start: async ({ onSessionId }: { onSessionId?: (id: string) => void }) => { onSessionId?.("session-abc"); return { sessionId: "session-abc", dirName: "-d" } } } as unknown as AgentRuntime
      await PERSONAL_EDITION.turns.start(syntheticRequest(), 0, starter, { dirName: "-d", cwd: "/w", message: "Go" })
      const runtime = fakeRuntime("claude", { answerQuestion: vi.fn(async () => ({ message: { message: "Blue" } })) })
      const { res } = await post(registryOf({ claude: runtime }), { sessionId: "session-abc", toolUseId: "tu-1", answers: "Blue", commandId: 5 }, "session-abc")
      expect([res._getStatus(), res._getData()]).toEqual([400, { error: "commandId must be a string" }])
      expect(runtime.answerQuestion).not.toHaveBeenCalled()
      expect(await actorsOf("session-abc")).toMatchObject({ who: "people" })
    } finally {
      __resetActorsForTest()
      installConnectionsDirectory(null)
    }
  })
})
