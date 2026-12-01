import { describe, expect, it } from "vitest"
import { projectDirNameFor } from "@/lib/agents"
import { checkoutOf, mergeProjectsByFolder, nestWorktreeProjects } from "@/lib/projectWorktrees"
import { instanceDirName } from "../../../shared/session/instances"

const project = (path: string) => ({ dirName: path.replace(/[^a-z0-9]/gi, "-"), path })

describe("nestWorktreeProjects", () => {
  it("folds worktrees under their checkout and keeps the list order", () => {
    const nested = nestWorktreeProjects([
      project("/code/app/.claude/worktrees/a"),
      project("/code/lib"),
      project("/code/app/"),
      project("/code/app/.worktrees/b"),
    ])

    expect(nested.map((entry) => [entry.path, entry.worktrees.map((wt) => wt.path)])).toEqual([
      ["/code/lib", []],
      ["/code/app/", ["/code/app/.claude/worktrees/a", "/code/app/.worktrees/b"]],
    ])
  })

  it("keeps a worktree whose checkout is not listed", () => {
    const nested = nestWorktreeProjects([project("/code/app/.claude/worktrees/a")])

    expect(nested).toEqual([{ ...project("/code/app/.claude/worktrees/a"), worktrees: [] }])
  })
})

describe("checkoutOf", () => {
  it("leaves a session in its own folder where it is", () => {
    expect(checkoutOf("-code-app", "/code/app")).toEqual({ dirName: "-code-app", cwd: "/code/app" })
  })

  it("takes a worktree's session to the checkout, under the same agent", () => {
    const worktree = "/code/app/.claude/worktrees/a"
    expect(checkoutOf("-code-app--claude-worktrees-a", worktree)).toEqual({ dirName: "-code-app", cwd: "/code/app" })
    expect(checkoutOf(projectDirNameFor("codex", worktree), worktree))
      .toEqual({ dirName: projectDirNameFor("codex", "/code/app"), cwd: "/code/app" })
  })

  it("keeps the account the worktree's session runs under", () => {
    expect(checkoutOf(instanceDirName("work", "-code-app--claude-worktrees-a"), "/code/app/.claude/worktrees/a"))
      .toEqual({ dirName: instanceDirName("work", "-code-app"), cwd: "/code/app" })
  })
})

describe("mergeProjectsByFolder", () => {
  const entry = (dirName: string, path: string, sessionCount: number, lastModified: string | null) =>
    ({ dirName, path, sessionCount, lastModified })

  it("keeps one entry per folder, the newest agent's, counting every agent's sessions", () => {
    const claude = entry("-code-app", "/code/app", 3, "2026-11-01T00:00:00Z")
    const codex = entry(projectDirNameFor("codex", "/code/app"), "/code/app/", 2, "2026-11-20T00:00:00Z")
    const unused = entry(projectDirNameFor("copilot", "/code/app"), "/code/app", 0, null)
    const lib = entry("-code-lib", "/code/lib", 1, null)

    expect(mergeProjectsByFolder([claude, lib, codex, unused])).toEqual([{ ...codex, sessionCount: 5 }, lib])
    expect(mergeProjectsByFolder([codex, claude])).toEqual([{ ...codex, sessionCount: 5 }])
  })

  it("keeps a folder under an account of its own apart", () => {
    const shared = entry("-code-app", "/code/app", 3, null)
    const work = entry(instanceDirName("work", "-code-app"), "/code/app", 1, null)

    expect(mergeProjectsByFolder([shared, work])).toEqual([shared, work])
  })
})
