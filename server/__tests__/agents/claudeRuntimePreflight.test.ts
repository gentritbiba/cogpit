// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  claudeCliPath: vi.fn<() => string | undefined>(),
  createSDKSession: vi.fn(),
  resumeSDKSession: vi.fn(),
  observeSDKResult: vi.fn(),
}))
vi.mock("../../agents/claudeExecutable", () => ({ claudeCliPath: mocks.claudeCliPath }))
vi.mock("../../sdk-session", () => ({
  createSDKSession: mocks.createSDKSession,
  resumeSDKSession: mocks.resumeSDKSession,
  observeSDKResult: mocks.observeSDKResult,
  attachSubagentWatcher: () => {},
  describeErrorResult: (result: Record<string, unknown>) => String(result.result),
  sdkSessions: new Map(),
  isSDKQueryLive: () => false,
}))

import { tmpdir } from "node:os"
import { claudeRuntime } from "../../agents/claudeRuntime"
import { AGENT_NOT_INSTALLED } from "../../agents/spawnError"

const notInstalled = expect.objectContaining({
  code: AGENT_NOT_INSTALLED,
  message: expect.stringMatching(/^Claude Code isn't installed on this computer\.\nInstall it from https:\/\/code\.claude\.com\/docs\/en\/setup/),
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe("claudeRuntime without a Claude Code binary", () => {
  it("refuses to start in plain words instead of spawning the SDK", async () => {
    mocks.claudeCliPath.mockReturnValue(undefined)
    await expect(claudeRuntime.start({ cwd: "/work", dirName: "-work", message: "hi" })).rejects.toEqual(notInstalled)
    expect(mocks.createSDKSession).not.toHaveBeenCalled()
  })

  it("treats a configured path that no longer exists the same way", async () => {
    mocks.claudeCliPath.mockReturnValue("/nowhere/claude")
    await expect(claudeRuntime.send("11111111-1111-4111-8111-111111111111", { message: "hi" })).rejects.toEqual(notInstalled)
    expect(mocks.resumeSDKSession).not.toHaveBeenCalled()
  })
})

describe("claudeRuntime resuming a stored session", () => {
  const request = { message: "continue", cwd: tmpdir(), filePath: "/projects/stored.jsonl" }
  const failed = { type: "result", is_error: true, result: "Claude Code process exited with code 1" }

  beforeEach(() => {
    mocks.claudeCliPath.mockReturnValue(process.execPath)
    mocks.resumeSDKSession.mockImplementation(() => ({ sessionId: "stored", onResult: null }))
  })

  it("leaves a queued message's failure to the chat, whose request was answered long ago", async () => {
    mocks.observeSDKResult.mockReturnValue({ completion: Promise.resolve(failed) })
    const outcome = await claudeRuntime.send("stored", { ...request, commandId: "command-0001" })
    const state = mocks.resumeSDKSession.mock.results[0]!.value
    expect(mocks.observeSDKResult).toHaveBeenCalledWith(state, 1)
    expect(state.onResult).toBeNull()
    expect(outcome).toMatchObject({ delivery: "started" })
    expect(await outcome.completion).toEqual({ isError: true, message: failed.result })
  })

  it("reports any other message's failure on the request still waiting for it", async () => {
    const outcome = await claudeRuntime.send("stored", request)
    mocks.resumeSDKSession.mock.results[0]!.value.onResult(failed)
    expect(mocks.observeSDKResult).not.toHaveBeenCalled()
    expect(await outcome.completion).toEqual({ isError: true, message: failed.result })
  })
})
