import { describe, it, expect } from "vitest"
import { classifyAttention, rollUpCrews, workingChip } from "../attentionGroups"
import type { MemberStatus } from "../crew"
import type { ActiveSessionInfo, RunningProcess } from "../types"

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

function procs(...ids: string[]): Map<string, RunningProcess> {
  return new Map(ids.map((id) => [id, {
    pid: 1, memMB: 100, cpu: 1, sessionId: id, tty: "ttys001", startTime: "10:00",
  }]))
}

describe("classifyAttention", () => {
  it("leaves out every session the user cannot act on", () => {
    const blocked = makeSession({ sessionId: "blocked", agentStatus: "tool_use" })
    const idle = makeSession({ sessionId: "idle", agentStatus: "idle" })
    const finished = makeSession({ sessionId: "finished", agentStatus: "completed" })
    const mine = makeSession({ sessionId: "mine", agentStatus: "deferred" })
    const canAct = (session: ActiveSessionInfo) => session.sessionId === "mine"

    const needsYou = classifyAttention(
      [blocked, idle, finished, mine],
      procs("blocked", "idle"),
      new Set(["finished"]),
      new Set(["blocked"]),
      undefined,
      undefined,
      undefined,
      canAct,
    )

    expect(needsYou).toEqual([{ session: mine, reason: "deferred" }])
  })

  it("puts deferred sessions in needsYou with a deferred reason", () => {
    // Distinct from "permission": a deferred hook is cleared by resuming the
    // session, a live request by answering it. The strip only offers Resume
    // for the former.
    const s = makeSession({ agentStatus: "deferred" })
    const needsYou = classifyAttention([s], new Map(), new Set())
    expect(needsYou).toEqual([{ session: s, reason: "deferred" }])
  })

  it("puts sessions with a live permission request in needsYou", () => {
    const s = makeSession({ sessionId: "perm", agentStatus: "tool_use" })
    const needsYou = classifyAttention(
      [s], procs("perm"), new Set(), new Set(["perm"]),
    )
    expect(needsYou).toEqual([{ session: s, reason: "permission" }])
  })

  it("puts sessions blocked on a question in needsYou, despite a tool_use status", () => {
    // A question-blocked session still reports tool_use, so without the
    // explicit set it would pass for working.
    const s = makeSession({ sessionId: "ask", agentStatus: "tool_use" })
    const needsYou = classifyAttention(
      [s], procs("ask"), new Set(), undefined, new Set(["ask"]),
    )
    expect(needsYou).toEqual([{ session: s, reason: "question" }])
  })

  it("puts a session parked on an MCP prompt or CLI dialog in needsYou", () => {
    // Same blind spot as a question: the CLI is parked on a callback, so the
    // session keeps reporting tool_use while nothing moves.
    const s = makeSession({ sessionId: "mcp", agentStatus: "tool_use" })
    const needsYou = classifyAttention(
      [s], procs("mcp"), new Set(), undefined, undefined, new Set(["mcp"]),
    )
    expect(needsYou).toEqual([{ session: s, reason: "prompt" }])
  })

  it("puts a session waiting for Copilot plan review in needsYou", () => {
    const s = makeSession({ sessionId: "plan", agentStatus: "tool_use" })
    const needsYou = classifyAttention(
      [s], procs("plan"), new Set(), undefined, undefined, undefined, new Set(["plan"]),
    )
    expect(needsYou).toEqual([{ session: s, reason: "plan" }])
  })

  it("prefers the permission reason when a session somehow has both", () => {
    const s = makeSession({ sessionId: "both", agentStatus: "tool_use" })
    const needsYou = classifyAttention(
      [s], procs("both"), new Set(), new Set(["both"]), new Set(["both"]),
    )
    expect(needsYou).toEqual([{ session: s, reason: "permission" }])
  })

  it("puts live idle sessions in needsYou as waiting", () => {
    const cli = makeSession({ sessionId: "cli", agentStatus: "idle" })
    const native = makeSession({ sessionId: "native", isActive: true, agentStatus: "idle" })
    const needsYou = classifyAttention([cli, native], procs("cli"), new Set())
    expect(needsYou.map((i) => i.reason)).toEqual(["waiting", "waiting"])
  })

  it.each(["thinking", "tool_use", "processing", "compacting", "awaiting_agents", undefined] as const)(
    "leaves out a live session whose status is %s",
    (agentStatus) => {
      expect(classifyAttention([makeSession({ agentStatus })], procs("sess-1"), new Set())).toEqual([])
    },
  )

  it("surfaces newly completed sessions as done, even after the process exits", () => {
    const withProc = makeSession({ sessionId: "a", agentStatus: "completed" })
    const procGone = makeSession({ sessionId: "b", agentStatus: "completed" })
    const needsYou = classifyAttention([withProc, procGone], procs("a"), new Set(["a", "b"]))
    expect(needsYou.map((i) => i.reason)).toEqual(["done", "done"])
  })

  it("excludes stale completed sessions that did not just finish", () => {
    const s = makeSession({ sessionId: "a", agentStatus: "completed" })
    const needsYou = classifyAttention([s], procs("a"), new Set())
    expect(needsYou).toEqual([])
  })

  it("excludes recent dead sessions entirely", () => {
    const s = makeSession()
    const needsYou = classifyAttention([s], new Map(), new Set())
    expect(needsYou).toEqual([])
  })

  it("excludes idle teammates but keeps deferred teammates", () => {
    const teammate = { teamName: "team", agentName: "cc-research", teamLeadSessionId: "lead" }
    const idle = makeSession({ sessionId: "t1", agentStatus: "idle", ...teammate })
    const blocked = makeSession({ sessionId: "t2", agentStatus: "deferred", ...teammate })
    const needsYou = classifyAttention([idle, blocked], procs("t1", "t2"), new Set())
    expect(needsYou).toEqual([{ session: blocked, reason: "deferred" }])
  })

  it("orders newest-first", () => {
    const older = makeSession({ sessionId: "old", agentStatus: "idle", lastModified: "2026-07-18T09:00:00Z" })
    const newer = makeSession({ sessionId: "new", agentStatus: "idle", lastModified: "2026-07-18T11:00:00Z" })
    const needsYou = classifyAttention([older, newer], procs("old", "new"), new Set())
    expect(needsYou.map((item) => item.session.sessionId)).toEqual(["new", "old"])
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

describe("classifyAttention — sessions with no local process", () => {
  // Every fixture above is dated well outside the activity window, so these
  // pin the recency branch that made a PID optional. A terminal-launched
  // `claude` has no --session-id in argv, so buildProcMap never maps it.
  const FRESH = new Date(Date.now() - 30_000).toISOString()
  const STALE = new Date(Date.now() - 10 * 60_000).toISOString()

  it("asks for attention over a recently active idle session without a mapped process", () => {
    const s = makeSession({ sessionId: "remote", agentStatus: "idle", lastModified: FRESH })
    expect(classifyAttention([s], new Map(), new Set())).toEqual([{ session: s, reason: "waiting" }])
  })

  it("does not ask for attention over a stale idle session", () => {
    // Otherwise a terminal someone closed sits under "Needs you" indefinitely.
    const s = makeSession({ sessionId: "idle-old", agentStatus: "idle", lastModified: STALE })
    expect(classifyAttention([s], new Map(), new Set())).toEqual([])
  })
})

describe("rollUpCrews", () => {
  const NOW = Date.now()
  const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
  const root = makeSession({ sessionId: "root", agentStatus: "completed", lastActivityAt: minutesAgo(90) })
  const other = makeSession({ sessionId: "other", agentStatus: "deferred", lastActivityAt: minutesAgo(5) })
  const members = [
    makeSession({ sessionId: "blocked", lastActivityAt: minutesAgo(42) }),
    makeSession({ sessionId: "blocked-later", lastActivityAt: minutesAgo(3) }),
    makeSession({ sessionId: "busy" }),
  ]
  const statusOf = (states: Record<string, MemberStatus["state"]>) => (member: ActiveSessionInfo): MemberStatus =>
    ({ state: states[member.sessionId] ?? "done" })

  it("lists a root whose members wait as needing the user, with the longest wait", () => {
    const own = classifyAttention([root, other], new Map(), new Set())
    const items = rollUpCrews(own, [root, other], new Map([["root", members]]), statusOf({ blocked: "needs-you", "blocked-later": "needs-you", busy: "working" }))

    expect(items.map((item) => [item.session.sessionId, item.reason])).toEqual([["other", "deferred"], ["root", "crew"]])
    expect(items[1]!.crew).toMatchObject({ needsYou: 2, working: 1, longestWaitSince: minutesAgo(42) })
  })

  it("leaves out a root whose members only work", () => {
    const own = classifyAttention([root], new Map(), new Set())
    expect(rollUpCrews(own, [root], new Map([["root", members]]), statusOf({ busy: "working" }))).toEqual([])
  })

  it("keeps a root's own reason and adds what its crew waits on", () => {
    const blockedRoot = makeSession({ sessionId: "root", agentStatus: "deferred" })
    const own = classifyAttention([blockedRoot], new Map(), new Set())
    const items = rollUpCrews(own, [blockedRoot], new Map([["root", members]]), statusOf({ blocked: "needs-you" }))
    expect(items).toEqual([expect.objectContaining({ reason: "deferred", crew: expect.objectContaining({ needsYou: 1 }) })])
  })

  it("does not count members waiting on requests the user cannot answer", () => {
    const own = classifyAttention([root], new Map(), new Set())
    const items = rollUpCrews(own, [root], new Map([["root", members]]), statusOf({ blocked: "needs-you" }), (session) => session.sessionId !== "blocked")
    expect(items).toEqual([])
  })
})
