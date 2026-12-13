import { describe, it, expect } from "vitest"
import { attentionBySession, workingChip } from "../attentionGroups"
import type { ActiveSessionInfo } from "../types"

function makeSession(overrides: Partial<ActiveSessionInfo> = {}): ActiveSessionInfo {
  return {
    dirName: "-Users-me-project",
    projectShortName: "project",
    fileName: "session.jsonl",
    sessionId: "sess-1",
    lastModified: "2026-07-18T10:00:00Z",
    size: 100,
    ...overrides,
  }
}

describe("attentionBySession", () => {
  it("counts real decisions, ignores idle and completed work, and opens the blocked child", () => {
    const sessions = [
      makeSession({ sessionId: "idle", agentStatus: "idle" }),
      makeSession({ sessionId: "done", agentStatus: "completed" }),
      makeSession({ sessionId: "hidden", agentStatus: "deferred" }),
      makeSession({ sessionId: "child" }),
    ]
    const items = attentionBySession({
      permissionsBySession: new Map(), dialogsBySession: new Map(), elicitationsBySession: new Map(),
      questionsBySession: new Map([["child", ["first", "first", "second"].map((toolUseId) =>
        ({ sessionId: "child", toolUseId, askedAt: 1000, questions: [] }))]]), awaitingPlan: new Set(),
    }, sessions, (s) => s.sessionId !== "hidden")
    expect(items[0].count).toBe(2)
    expect(items.map(({session}) => session.sessionId)).toEqual(["child"])
  })
})

describe("workingChip", () => {
  it("shows the tool name during tool use", () => {
    expect(workingChip(makeSession({ agentStatus: "tool_use", agentToolName: "Bash" }))).toBe("Bash")
  })

  it("falls back to a generic label when the tool name is missing", () => {
    expect(workingChip(makeSession({ agentStatus: "tool_use" }))).toBe("Tool")
  })

  it("labels awaiting_agents as agents running", () => {
    expect(workingChip(makeSession({ agentStatus: "awaiting_agents" }))).toBe("Agents running")
  })

  it("labels phases and defaults to Running", () => {
    expect(workingChip(makeSession({ agentStatus: "thinking" }))).toBe("Thinking")
    expect(workingChip(makeSession())).toBe("Running")
  })
})
