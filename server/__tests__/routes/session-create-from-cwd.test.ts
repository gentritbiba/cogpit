// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_KINDS, agentKindForDirName, descriptorFor } from "../../../shared/session/agent-descriptors"

const { start, recordSessionOrigin } = vi.hoisted(() => ({ start: vi.fn(), recordSessionOrigin: vi.fn() }))
vi.mock("../../agents/runtimes", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  runtimeFor: () => ({ descriptor: { displayName: "Test agent", capabilities: { worktrees: true } }, start }),
}))
vi.mock("../../sessionStartup/readiness", () => ({ worktreeStartups: { run: vi.fn(async (options) => options.start({ beforeFirstTurn: async () => {} })) } }))
vi.mock("../../lib/sessionOrigins", () => ({ recordSessionOrigin }))
// "/work/my-app" is made up; a missing folder is covered in sessionCwd.test.ts.
vi.mock("../../lib/folders", () => ({ sessionFolderProblem: async () => null }))

import { createSession } from "../../lib/sessionCreate"
import { orchestrationStore } from "../../orchestration/storage"

const defaultKind = agentKindForDirName(undefined)
const otherKind = AGENT_KINDS.find((kind) => kind !== defaultKind && !descriptorFor(kind).cli.requiresConfiguration)!

beforeEach(() => {
  recordSessionOrigin.mockReset()
  start.mockReset().mockImplementation(async (req: { dirName: string }) => ({
    sessionId: "child-1",
    dirName: req.dirName,
    fileName: "child-1.jsonl",
    filePath: "/tmp/child-1.jsonl",
  }))
})

describe("createSession", () => {
  it("applies the account default to children and allows an explicit system login", async () => {
    const store = orchestrationStore()
    store.putInstance({ id: "other", label: "Other", homeDir: "/tmp/other", agent: defaultKind, createdAt: 1 })
    store.setDefaultAccount(defaultKind, "other")
    try {
      const input = { cwd: "/work/my-app", message: "hi", parentSessionId: "parent" }
      const dir = descriptorFor(defaultKind).dirName.encode(input.cwd)
      expect((await createSession(input)).dirName).toBe(`instance__other__${dir}`)
      expect((await createSession({ ...input, instanceId: "default" })).dirName).toBe(dir)
      await expect(createSession({ ...input, instanceId: "bad_id" })).rejects.toMatchObject({ status: 400 })
    } finally {
      store.deleteInstance("other")
    }
  })

  it("derives the project from cwd alone for the default agent", async () => {
    await createSession({ cwd: "/work/my-app", message: "hi" })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      dirName: descriptorFor(defaultKind).dirName.encode("/work/my-app"),
      cwd: "/work/my-app",
      message: "hi",
    }))
  })

  it("derives it for the agent the caller picks", async () => {
    await createSession({ cwd: "/work/my-app", agent: otherKind, message: "hi" })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      dirName: descriptorFor(otherKind).dirName.encode("/work/my-app"),
    }))
  })

  it("records the parent, and only when one is given", async () => {
    await createSession({ cwd: "/work/my-app", message: "hi", parentSessionId: "parent-1" })
    expect(recordSessionOrigin).toHaveBeenCalledWith("child-1", { parentSessionId: "parent-1" })

    await createSession({ cwd: "/work/my-app", message: "hi" })
    expect(recordSessionOrigin).toHaveBeenCalledTimes(1)
  })

  it("records the name a spawned session was given", async () => {
    await createSession({ cwd: "/work/my-app", message: "hi", parentSessionId: "parent-1", name: "w3-rooftop" })
    expect(recordSessionOrigin).toHaveBeenCalledWith("child-1", { parentSessionId: "parent-1", name: "w3-rooftop" })
  })

  it("binds the conversation to the initialized worktree directory", async () => {
    const cwd = "/work/my-app/.claude/worktrees/worker"
    start.mockResolvedValueOnce({ sessionId: "worktree-child", dirName: descriptorFor(defaultKind).dirName.encode(cwd), cwd, fileName: "worktree-child.jsonl", filePath: "/tmp/worktree-child.jsonl" })
    await createSession({ cwd: "/work/my-app", message: "hi", worktreeName: "worker" })
    expect(orchestrationStore().findConversation({ hostId: "local", agent: defaultKind, instanceId: "default", sessionId: "worktree-child" })?.binding.cwd).toBe(cwd)
  })

  it("refuses a request with neither a project nor an absolute cwd", async () => {
    await expect(createSession({ message: "hi" })).rejects.toMatchObject({ status: 400 })
    await expect(createSession({ cwd: "relative/path", message: "hi" })).rejects.toMatchObject({ status: 400 })
    expect(start).not.toHaveBeenCalled()
  })
})
