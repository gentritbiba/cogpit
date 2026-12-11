// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const config = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }))
vi.mock("../../config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config")>()),
  getConfig: () => config.value,
}))

import { codeModeSettings } from "../../agents/codeModeSettings"

beforeEach(() => {
  config.value = null
  vi.stubEnv("COGPIT_WORKER_MACHINE_CONFIG_PATH", "")
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("codeModeSettings", () => {
  it("asks for Code Mode through the settings env while the setting is on", () => {
    config.value = { claudeDir: "/home/me/.claude", codeMode: true }
    expect(codeModeSettings()).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } })
  })

  it("adds nothing while the setting is off or there is no config", () => {
    expect(codeModeSettings()).toEqual({})
    config.value = { claudeDir: "/home/me/.claude" }
    expect(codeModeSettings()).toEqual({})
  })

  it("reads the machine's setting in a provider-account worker, at each launch", () => {
    const dir = mkdtempSync(join(tmpdir(), "cogpit-code-mode-"))
    try {
      const machineConfig = join(dir, "config.local.json")
      vi.stubEnv("COGPIT_WORKER_MACHINE_CONFIG_PATH", machineConfig)
      // The worker's own config is its account's, which never carries the setting.
      config.value = { claudeDir: "/accounts/work", codeMode: true }
      writeFileSync(machineConfig, JSON.stringify({ claudeDir: "/home/me/.claude" }))
      expect(codeModeSettings()).toEqual({})
      writeFileSync(machineConfig, JSON.stringify({ claudeDir: "/home/me/.claude", codeMode: true }))
      expect(codeModeSettings()).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } })
      rmSync(machineConfig)
      expect(codeModeSettings()).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
