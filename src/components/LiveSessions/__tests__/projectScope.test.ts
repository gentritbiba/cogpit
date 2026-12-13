import { describe, expect, it } from "vitest"

import { mergeSessions, projectScopeOptions, scopeSessions } from "../projectScope"
import type { ActiveSessionInfo, RunningProcess } from "../types"

function session(sessionId: string, overrides: Partial<ActiveSessionInfo> = {}): ActiveSessionInfo {
  return {
    dirName: "-home-me-app",
    projectShortName: "app",
    fileName: `${sessionId}.jsonl`,
    sessionId,
    cwd: "/home/me/app",
    lastModified: "2026-09-10T10:00:00Z",
    size: 100,
    ...overrides,
  }
}

function proc(sessionId: string): RunningProcess {
  return { pid: 1, memMB: 10, cpu: 0, sessionId, tty: "ttys001", startTime: "10:00" }
}

describe("projectScopeOptions", () => {
  it("folds Claude Code worktrees into their project and counts them", () => {
    const sessions = [
      session("wt-a", { dirName: "-home-me-app--claude-worktrees-a", cwd: "/home/me/app/.claude/worktrees/a" }),
      session("wt-a-2", { dirName: "-home-me-app--claude-worktrees-a", cwd: "/home/me/app/.claude/worktrees/a" }),
      session("wt-b", { dirName: "-home-me-app--claude-worktrees-b", cwd: "/home/me/app/.claude/worktrees/b" }),
    ]

    const [option, ...rest] = projectScopeOptions(sessions, new Map(), { "-home-me-app": "App" }, new Map())

    expect(rest).toEqual([])
    expect(option).toMatchObject({
      key: "me/app",
      customName: "App",
      dirName: "-home-me-app",
      cwd: "/home/me/app",
      total: 3,
      worktrees: 2,
    })
  })

  it("lists one option per project, newest project first, with counts", () => {
    const sessions = [
      session("old-lib", { dirName: "-home-me-lib", cwd: "/home/me/lib", lastModified: "2026-09-01T10:00:00Z" }),
      session("app-1", { lastModified: "2026-09-11T10:00:00Z" }),
      session("app-2", { lastModified: "2026-09-10T10:00:00Z" }),
    ]
    const procs = new Map([["app-1", proc("app-1")]])

    const options = projectScopeOptions(sessions, procs, {}, new Map([["app-2", 2]]))

    expect(options.map((option) => option.key)).toEqual(["me/app", "me/lib"])
    expect(options[0]).toMatchObject({
      dirName: "-home-me-app",
      cwd: "/home/me/app",
      dirNames: ["-home-me-app"],
      total: 2,
      live: 1,
      needsYou: 2,
    })
    expect(options[1]).toMatchObject({ total: 1, live: 0, needsYou: 0 })
  })

  it("names the option after the checkout, not a worktree, and remembers every directory", () => {
    const sessions = [
      session("wt", {
        dirName: "-home-me-app--worktrees-feature",
        cwd: "/home/me/app/.worktrees/feature",
        lastModified: "2026-09-11T10:00:00Z",
      }),
      session("main"),
    ]

    const [option] = projectScopeOptions(sessions, new Map(), { "-home-me-app": "App" }, new Map())

    expect(option).toMatchObject({
      key: "me/app",
      customName: "App",
      dirName: "-home-me-app",
      cwd: "/home/me/app",
      dirNames: ["-home-me-app--worktrees-feature", "-home-me-app"],
    })
  })
})

describe("scopeSessions", () => {
  it("keeps every session for the all-projects scope and only the project's own otherwise", () => {
    const sessions = [session("a"), session("b", { dirName: "-home-me-lib", cwd: "/home/me/lib" })]

    expect(scopeSessions(sessions, null)).toBe(sessions)
    expect(scopeSessions(sessions, "me/lib").map((s) => s.sessionId)).toEqual(["b"])
    expect(scopeSessions(sessions, "me/none")).toEqual([])
  })
})

describe("scopeSessions with crews", () => {
  const coordinator = session("coordinator", { dirName: "-home-me-ops", cwd: "/home/me/ops" })
  const lane = session("lane", {
    dirName: "-home-me-lane", cwd: "/home/me/lane",
    crew: { rootId: "coordinator", parentId: "coordinator", startedAt: 1 },
  })
  const stray = session("stray", {
    dirName: "-home-me-lane", cwd: "/home/me/lane",
    crew: { rootId: "elsewhere", parentId: "elsewhere", startedAt: 2 },
  })
  const all = [coordinator, lane, stray]

  it("brings a root's crew into its project from other folders", () => {
    expect(scopeSessions(all, "me/ops", true).map((s) => s.sessionId)).toEqual(["coordinator", "lane"])
  })

  it("keeps a member in its own folder's project too, where it stands on its own", () => {
    expect(scopeSessions(all, "me/lane", true).map((s) => s.sessionId)).toEqual(["lane", "stray"])
  })

  it("scopes by folder alone when crews are not grouped", () => {
    expect(scopeSessions(all, "me/ops", false).map((s) => s.sessionId)).toEqual(["coordinator"])
  })

  it("counts the sessions in a project that carry a crew", () => {
    const [option] = projectScopeOptions([coordinator], new Map(), {}, new Map(), new Map([["coordinator", [lane]]]))
    expect(option).toMatchObject({ key: "me/ops", total: 1, crews: 1 })
  })
})

describe("mergeSessions", () => {
  it("adds older sessions the list lacks and keeps everything newest first", () => {
    const listed = [session("new", { lastModified: "2026-09-11T10:00:00Z" })]
    const older = [
      session("new", { lastModified: "2026-09-11T10:00:00Z" }),
      session("old", { lastModified: "2026-09-01T10:00:00Z" }),
    ]

    expect(mergeSessions(listed, older).map((s) => s.sessionId)).toEqual(["new", "old"])
    expect(mergeSessions(listed, [])).toBe(listed)
    expect(mergeSessions(listed, [listed[0]])).toBe(listed)
  })
})
