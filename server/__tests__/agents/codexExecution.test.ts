// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { join, resolve } from "node:path"
import { CodexAppServerError, type CodexThread } from "../../agents/codexAppServer"
import { codexSessionConfig } from "../../agents/codexSessionConfig"
import type { AgentConnections } from "../../connections/launches"

vi.mock("../../agents/codexSessionConfig", () => ({ codexSessionConfig: vi.fn(async () => ({})) }))
const edition = vi.hoisted(() => ({ connectionsForAgent: vi.fn((..._args: unknown[]): AgentConnections | null => null) }))
vi.mock("../../connections/launches", () => edition)

beforeEach(() => {
  vi.mocked(codexSessionConfig).mockReset().mockResolvedValue({})
  edition.connectionsForAgent.mockReset().mockReturnValue(null)
})

function connections(revision: string) {
  return { servers: [], bearer: "launch", hostAccounts: true, hostServers: true, revision, bind: vi.fn<AgentConnections["bind"]>() }
}
import {
  buildCodexAccessSettings,
  buildCodexUserInput,
  continueCodexExecution,
  getCodexThreadIdentity,
  isCodexAppServerUnavailable,
  startCodexExecution,
  type CodexExecutionClient,
} from "../../agents/codexExecution"

function thread(overrides: Record<string, unknown> = {}): CodexThread {
  return { id: "thread-1", turns: [], ...overrides }
}

function client(overrides: Partial<CodexExecutionClient> = {}): CodexExecutionClient {
  return {
    start: vi.fn().mockResolvedValue({}),
    startThread: vi.fn().mockResolvedValue({ thread: thread() }),
    resumeThread: vi.fn().mockResolvedValue({ thread: thread() }),
    startTurn: vi.fn().mockResolvedValue({ turn: { id: "turn-new" } }),
    steerTurn: vi.fn().mockResolvedValue({ turnId: "turn-active" }),
    interruptTurn: vi.fn().mockResolvedValue({}),
    getActiveTurnId: vi.fn(),
    call: vi.fn().mockResolvedValue({}),
    ...overrides,
  }
}

describe("Codex execution mappings", () => {

  it("waits for initialized-cwd readiness before delivering the first turn", async () => {
    const runtime = client({ startThread: vi.fn().mockResolvedValue({ thread: thread({ cwd: "/native/worktree" }) }) })
    let release!: () => void
    const ready = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const started = startCodexExecution(runtime, { cwd: "/project", message: "First prompt", beforeFirstTurn: ready })
    await vi.waitFor(() => expect(ready).toHaveBeenCalledWith({ cwd: "/native/worktree", sessionId: "thread-1" }))
    expect(runtime.startTurn).not.toHaveBeenCalled()
    release(); await started
    expect(runtime.startTurn).toHaveBeenCalledOnce()
  })

  it("never delivers the first turn after readiness fails", async () => {
    const runtime = client()
    const revoked = new Error("grant revoked")
    await expect(startCodexExecution(runtime, { cwd: "/work", message: "Never send", beforeFirstTurn: async () => { throw revoked } })).rejects.toBe(revoked)
    expect(runtime.startTurn).not.toHaveBeenCalled()
  })

  it("never starts or resumes an idle thread for an informational notice", async () => {
    const runtime = client()
    expect(await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Crew notice", onlyWhileRunning: true })).toEqual({ action: "busy", threadId: "thread-1" })
    expect(runtime.resumeThread).not.toHaveBeenCalled()
    expect(runtime.startTurn).not.toHaveBeenCalled()
  })
  it("delivers an informational notice into an active turn", async () => {
    const runtime = client({ getActiveTurnId: vi.fn().mockReturnValue("running") })
    expect(await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Crew notice", onlyWhileRunning: true, deliveryIntent: "steer" })).toMatchObject({ action: "steered" })
    expect(runtime.steerTurn).toHaveBeenCalledWith("thread-1", expect.anything(), "running")
    expect(runtime.startTurn).not.toHaveBeenCalled()
  })
  it("passes the context limit on start and resume without losing browser configuration", async () => {
    vi.mocked(codexSessionConfig).mockResolvedValue({ developer_instructions: "Browser instructions" })
    const runtime = client()
    await startCodexExecution(runtime, { cwd: "/work", message: "Build", contextWindowTokens: 1000000 })
    expect(runtime.startThread).toHaveBeenCalledWith(expect.objectContaining({
      config: { model_context_window: 1000000, developer_instructions: "Browser instructions" },
    }))
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Next", contextWindowTokens: 200000, reloadContextWindow: true })
    expect(runtime.resumeThread).toHaveBeenLastCalledWith("thread-1", expect.objectContaining({
      config: { model_context_window: 200000, developer_instructions: "Browser instructions" },
    }))
    expect(runtime.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId: "thread-1" })
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Reset", contextWindowTokens: null, reloadContextWindow: true })
    expect(runtime.resumeThread).toHaveBeenLastCalledWith("thread-1", expect.objectContaining({
      config: { developer_instructions: "Browser instructions" },
    }))
  })

  it("omits the override for defaults and unsubscribes before an idle reset", async () => {
    const runtime = client()
    await startCodexExecution(runtime, { cwd: "/work", contextWindowTokens: null })
    expect(runtime.startThread).toHaveBeenCalledWith(expect.not.objectContaining({ config: expect.anything() }))
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Reset", contextWindowTokens: null, reloadContextWindow: true })
    expect(runtime.resumeThread).toHaveBeenCalledWith("thread-1", { cwd: "/work", config: {} })
    expect(vi.mocked(runtime.call).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runtime.resumeThread).mock.invocationCallOrder[0])
  })

  it("keeps a running turn subscribed when a limit changes while steering", async () => {
    const runtime = client({ getActiveTurnId: vi.fn().mockReturnValue("running") })
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Steer", contextWindowTokens: 1000000, reloadContextWindow: true })
    expect(runtime.call).not.toHaveBeenCalled()
    expect(runtime.resumeThread).not.toHaveBeenCalled()
    expect(runtime.steerTurn).toHaveBeenCalled()
  })

  it("maps workspace, plan, and explicit full access safely", () => {
    expect(buildCodexAccessSettings()).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    })
    expect(buildCodexAccessSettings({ mode: "plan" })).toEqual({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only",
    })
    expect(buildCodexAccessSettings({ mode: "bypassPermissions" })).toEqual({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
    })
  })

  it("routes automatic reviews through the sandbox and restores user review when disabled", async () => {
    const runtime = client()
    await startCodexExecution(runtime, { cwd: "/work", message: "Build", permissions: { mode: "auto" } })
    expect(runtime.startThread).toHaveBeenCalledWith(expect.objectContaining({ sandbox: "workspace-write", approvalsReviewer: "auto_review" }))
    expect(runtime.startTurn).toHaveBeenCalledWith(expect.objectContaining({ sandboxPolicy: expect.objectContaining({ type: "workspaceWrite" }), approvalsReviewer: "auto_review" }))
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Next", permissions: { mode: "default" } })
    expect(runtime.resumeThread).toHaveBeenLastCalledWith("thread-1", expect.objectContaining({ approvalsReviewer: "user" }))
    expect(runtime.startTurn).toHaveBeenLastCalledWith(expect.objectContaining({ approvalsReviewer: "user" }))
  })

  it("converts text and images into native UserInput", () => {
    expect(buildCodexUserInput("Inspect this", [
      { data: "YWJj", mediaType: "image/png" },
      { data: "data:image/jpeg;base64,ZGVm", mediaType: "image/jpeg" },
    ])).toEqual([
      { type: "text", text: "Inspect this", text_elements: [] },
      { type: "image", url: "data:image/png;base64,YWJj" },
      { type: "image", url: "data:image/jpeg;base64,ZGVm" },
    ])
  })

  it("starts a configured thread then accepts its first turn", async () => {
    const runtime = client()
    await startCodexExecution(runtime, {
      cwd: "/work/project",
      message: "Build it",
      model: "gpt-5.6-sol",
      effort: "ultra",
      fastMode: true,
    })

    expect(runtime.startThread).toHaveBeenCalledWith({
      cwd: "/work/project",
      model: "gpt-5.6-sol",
      serviceTier: "priority",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    })
    expect(runtime.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-1",
      input: [{ type: "text", text: "Build it", text_elements: [] }],
      cwd: "/work/project",
      model: "gpt-5.6-sol",
      effort: "ultra",
      serviceTier: "priority",
      approvalPolicy: "on-request",
      sandboxPolicy: expect.objectContaining({ type: "workspaceWrite" }),
    }))
  })

  it("reports the new thread before asking it for a first turn that can still fail", async () => {
    const onThreadStarted = vi.fn()
    const runtime = client({ startTurn: vi.fn().mockRejectedValue(new Error("turn refused")) })

    await expect(startCodexExecution(runtime, { cwd: "/work", message: "Build" }, onThreadStarted))
      .rejects.toThrow("turn refused")

    expect(onThreadStarted.mock.calls).toEqual([["thread-1"]])
    expect(onThreadStarted.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(runtime.startTurn).mock.invocationCallOrder[0])
  })

  it("resumes an idle thread by id and starts a new turn", async () => {
    const runtime = client()
    const result = await continueCodexExecution(
      runtime,
      "thread-1",
      {
        cwd: "/work/project",
        message: "Continue",
        permissions: { mode: "plan" },
        fastMode: false,
      },
    )

    expect(runtime.resumeThread).toHaveBeenCalledWith("thread-1", {
      cwd: "/work/project",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only",
      serviceTier: null,
    })
    expect(runtime.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-1",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      serviceTier: null,
    }))
    expect(runtime.steerTurn).not.toHaveBeenCalled()
    expect(result).toEqual({ action: "started", threadId: "thread-1", turnId: "turn-new", turnModel: { fastMode: false } })
  })

  it("reports what a started turn runs on: what the send named, else what the thread reported", async () => {
    const resumed = { thread: thread(), model: "gpt-6.1-sol", reasoningEffort: "low", serviceTier: "priority" }
    const named = await continueCodexExecution(client({ resumeThread: vi.fn().mockResolvedValue(resumed) }), "thread-1", { cwd: "/work", message: "Go", effort: "xhigh", fastMode: false })
    const reported = await continueCodexExecution(client({ resumeThread: vi.fn().mockResolvedValue({ ...resumed, serviceTier: null }) }), "thread-1", { cwd: "/work", message: "Go" })
    const started = await startCodexExecution(client({ startThread: vi.fn().mockResolvedValue(resumed) }), { cwd: "/work", message: "Go" })

    expect(named).toMatchObject({ turnModel: { model: "gpt-6.1-sol", effort: "xhigh", fastMode: false } })
    expect(reported).toMatchObject({ turnModel: { model: "gpt-6.1-sol", effort: "low", fastMode: false } })
    expect(started.turnModel).toEqual({ model: "gpt-6.1-sol", effort: "low", fastMode: true })
  })

  it("steers a known active turn without resuming", async () => {
    const runtime = client({
      getActiveTurnId: vi.fn(() => "turn-active"),
    })
    const result = await continueCodexExecution(runtime, "thread-1", {
      cwd: "/work/project",
      message: "Focus on tests",
    })

    expect(runtime.resumeThread).not.toHaveBeenCalled()
    expect(runtime.call).not.toHaveBeenCalled()
    expect(runtime.steerTurn).toHaveBeenCalledWith(
      "thread-1",
      [{ type: "text", text: "Focus on tests", text_elements: [] }],
      "turn-active",
    )
    expect(result.action).toBe("steered")
  })

  it("preserves saved permission profiles and model settings when a resume omits overrides", async () => {
    const runtime = client()
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Continue" })

    expect(runtime.resumeThread).toHaveBeenCalledWith("thread-1", { cwd: "/work" })
    expect(runtime.startTurn).toHaveBeenCalledWith({
      threadId: "thread-1",
      input: [{ type: "text", text: "Continue", text_elements: [] }],
      cwd: "/work",
    })
  })

  it("configures browser routing and instructions before the first turn in full access mode", async () => {
    const config = { "shell_environment_policy.set.PATH": "/managed/bin:/usr/bin", developer_instructions: "Browser panel guidance" }
    vi.mocked(codexSessionConfig).mockResolvedValue(config)
    const runtime = client()
    await startCodexExecution(runtime, { cwd: "/work", message: "Open site", permissions: { mode: "bypassPermissions" } })
    expect(runtime.startThread).toHaveBeenCalledWith(expect.objectContaining({ config, approvalPolicy: "never", sandbox: "danger-full-access" }))
    expect(vi.mocked(runtime.startThread).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runtime.startTurn).mock.invocationCallOrder[0])
  })

  it("supplies browser configuration and the session id for disk resume", async () => {
    const config = { "shell_environment_policy.set.COGPIT_SESSION_ID": "thread-1" }
    vi.mocked(codexSessionConfig).mockResolvedValue(config)
    const runtime = client()
    await continueCodexExecution(runtime, "thread-1", { cwd: "/work", message: "Continue" })
    expect(codexSessionConfig).toHaveBeenCalledWith(runtime, "/work", "thread-1", null)
    expect(runtime.resumeThread).toHaveBeenCalledWith("thread-1", expect.objectContaining({ config }))
  })

  it("names the thread a new session's connections belong to before its first turn", async () => {
    const given = connections("one")
    edition.connectionsForAgent.mockReturnValue(given)
    const runtime = client({ startThread: vi.fn().mockResolvedValue({ thread: thread({ id: "thread-new" }) }) })
    await startCodexExecution(runtime, { cwd: "/work", message: "Go" })
    expect(edition.connectionsForAgent).toHaveBeenCalledWith("codex", null)
    expect(codexSessionConfig).toHaveBeenCalledWith(runtime, "/work", undefined, given)
    expect(given.bind).toHaveBeenCalledWith("thread-new")
    expect(given.bind.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runtime.startTurn).mock.invocationCallOrder[0])
  })

  it("reloads a loaded thread once its connections change, and only then", async () => {
    const loaded = thread({ id: "thread-reload" })
    const runtime = client({ startThread: vi.fn().mockResolvedValue({ thread: loaded }), resumeThread: vi.fn().mockResolvedValue({ thread: loaded }) })
    await startCodexExecution(runtime, { cwd: "/work", message: "Go" })
    await continueCodexExecution(runtime, "thread-reload", { cwd: "/work", message: "Again" })
    expect(runtime.call).not.toHaveBeenCalled()

    edition.connectionsForAgent.mockReturnValue(connections("one"))
    await continueCodexExecution(runtime, "thread-reload", { cwd: "/work", message: "With connections" })
    expect(runtime.call).toHaveBeenCalledExactlyOnceWith("thread/unsubscribe", { threadId: "thread-reload" })

    await continueCodexExecution(runtime, "thread-reload", { cwd: "/work", message: "Same ones" })
    expect(runtime.call).toHaveBeenCalledOnce()

    edition.connectionsForAgent.mockReturnValue(null)
    await continueCodexExecution(runtime, "thread-reload", { cwd: "/work", message: "None" })
    expect(runtime.call).toHaveBeenCalledTimes(2)

    edition.connectionsForAgent.mockReturnValue(connections(""))
    await continueCodexExecution(runtime, "thread-reload", { cwd: "/work", message: "A revision that reads as none" })
    expect(runtime.call).toHaveBeenCalledTimes(3)
  })

  it("reloads a thread another one may have loaded, once there is something to hold it to", async () => {
    const runtime = client({ resumeThread: vi.fn().mockResolvedValue({ thread: thread({ id: "thread-child" }) }) })
    edition.connectionsForAgent.mockReturnValue(connections("one"))
    await continueCodexExecution(runtime, "thread-child", { cwd: "/work", message: "Continue" })
    expect(runtime.call).toHaveBeenCalledExactlyOnceWith("thread/unsubscribe", { threadId: "thread-child" })
    await continueCodexExecution(runtime, "thread-child", { cwd: "/work", message: "Again" })
    expect(runtime.call).toHaveBeenCalledOnce()
  })

  it("steers an active turn discovered while resuming", async () => {
    const runtime = client({
      resumeThread: vi.fn().mockResolvedValue({
        thread: thread({ turns: [{ id: "turn-resumed", status: "inProgress" }] }),
      }),
    })
    await continueCodexExecution(runtime, "thread-1", {
      cwd: "/work/project",
      message: "Add this constraint",
    })

    expect(runtime.startTurn).not.toHaveBeenCalled()
    expect(runtime.call).not.toHaveBeenCalled()
    expect(runtime.steerTurn).toHaveBeenCalledWith(
      "thread-1",
      expect.any(Array),
      "turn-resumed",
    )
  })

  it("accepts only nested rollout paths inside the Codex sessions root", () => {
    // Host-native absolute paths, since the identity carries filePath through
    // as an OS path while fileName has to stay forward-slashed for the URL.
    const sessionsRoot = resolve("/codex/sessions")
    const rolloutPath = join(sessionsRoot, "2026", "07", "12", "rollout-thread-1.jsonl")

    expect(getCodexThreadIdentity(thread({ path: rolloutPath }), sessionsRoot)).toEqual({
      sessionId: "thread-1",
      fileName: "2026/07/12/rollout-thread-1.jsonl",
      filePath: rolloutPath,
    })
    expect(getCodexThreadIdentity(thread({
      path: resolve("/codex/outside/rollout-thread-1.jsonl"),
    }), sessionsRoot)).toBeNull()
    expect(getCodexThreadIdentity(thread({ path: null }), sessionsRoot)).toBeNull()
  })

  it("does not treat an ambiguous mutating RPC timeout as a legacy fallback", () => {
    expect(isCodexAppServerUnavailable(
      new CodexAppServerError("Codex app-server turn/start timed out after 30000ms"),
    )).toBe(false)
  })
})
