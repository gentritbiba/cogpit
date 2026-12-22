// @vitest-environment node
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ path: "", version: null as string | null }))
vi.mock("../../config", () => ({ getConfig: () => ({ agentExecutable: { source: "custom", path: mocks.path } }) }))
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(() => {
    if (mocks.version === null) throw new Error("no answer")
    return `${mocks.version} (Claude Code)\n`
  }),
}))

import { claudeLaunchOptions } from "../../agents/claudeExecutable"

function launchWith(path: string, version: string | null) {
  mocks.path = path
  mocks.version = version
  return claudeLaunchOptions()
}

describe("claudeLaunchOptions", () => {
  it.each([
    [null, "argv", "argv"],
    ["2.1.325", "argv", "argv"],
    ["2.1.326", "initialize", "argv"],
    ["2.1.327", "initialize", "initialize"],
    ["2.2.0", "initialize", "initialize"],
  ])("chooses MCP and settings delivery independently for %s", (version, mcpServersDelivery, settingsDelivery) => {
    const path = `/opt/${version}/claude`
    expect(launchWith(path, version)).toEqual({ pathToClaudeCodeExecutable: path, mcpServersDelivery, settingsDelivery })
  })

  it("asks a binary its version once per choice", async () => {
    const { execFileSync } = await import("node:child_process")
    vi.mocked(execFileSync).mockClear()
    launchWith("/opt/once/claude", "2.1.326")
    claudeLaunchOptions()
    expect(execFileSync).toHaveBeenCalledOnce()
  })

  it("sends settings and MCP servers in the initialize request to the installed SDK's CLI version", () => {
    const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")
    const { claudeCodeVersion } = JSON.parse(readFileSync(join(dirname(sdkEntry), "package.json"), "utf-8")) as { claudeCodeVersion: string }
    expect(launchWith("/opt/bundled-version/claude", claudeCodeVersion)).toMatchObject({ mcpServersDelivery: "initialize", settingsDelivery: "initialize" })
  })
})
