// @vitest-environment node
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { describeStartupFailure, restoreReportedConfig } from "../../agents/startupFailures"

/** The start failure Claude Code 2.1.326 wrote for an invalid global config file, paths swapped for the test's. */
function startupFailure(configDir: string, backupPath?: string) {
  const path = join(configDir, ".claude.json")
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 0,
    errors: [`Configuration error in ${path}: JSON Parse error: Property name must be a string literal\nA backup file exists at: ${backupPath}\nYou can manually restore it by running: cp -f "${backupPath}" "${path}"`],
    startup_failure_reason: "config_file_invalid",
    invalid_config_file: { path, is_global: true, backup_searched: true, ...(backupPath ? { backup_path: backupPath } : {}) },
  }
}

describe("a start refused over an invalid config file", () => {
  let configDir: string
  let backups: string
  const previous = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "config-repair-"))
    backups = join(configDir, "backups")
    mkdirSync(backups)
    process.env.CLAUDE_CONFIG_DIR = configDir
    writeFileSync(join(configDir, ".claude.json"), '{"numStartups": 3,')
  })

  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    rmSync(configDir, { recursive: true, force: true })
  })

  it("names the file and its backup ahead of the CLI's own words", () => {
    const backup = join(backups, ".claude.json.backup.1763400000000")
    const result = startupFailure(configDir, backup)
    const message = describeStartupFailure(result, result.errors[0])

    expect(message?.split("\n").slice(0, 3)).toEqual([
      "Claude Code can't start: a config file isn't valid JSON.",
      `File: ${join(configDir, ".claude.json")}`,
      `Backup: ${backup}`,
    ])
    expect(describeStartupFailure({ ...result, startup_failure_reason: "cwd_unavailable" }, "gone")).toBeNull()
  })

  it("puts back the backup the failure named, once", async () => {
    const backup = join(backups, ".claude.json.backup.1763400000000")
    writeFileSync(backup, '{"numStartups": 2}')
    describeStartupFailure(startupFailure(configDir, backup), "detail")

    await expect(restoreReportedConfig(join(configDir, ".claude.json"))).resolves.toEqual({ path: join(configDir, ".claude.json"), backupPath: backup })
    expect(readFileSync(join(configDir, ".claude.json"), "utf8")).toBe('{"numStartups": 2}')
    await expect(restoreReportedConfig(join(configDir, ".claude.json"))).rejects.toMatchObject({ status: 404 })
  })

  it.skipIf(process.platform === "win32")("replaces the file whole, keeping its mode", async () => {
    const config = join(configDir, ".claude.json")
    const backup = join(backups, ".claude.json.backup.1763400000000")
    writeFileSync(backup, '{"numStartups": 2}')
    chmodSync(config, 0o640)
    describeStartupFailure(startupFailure(configDir, backup), "detail")

    await restoreReportedConfig(config)

    expect(readFileSync(config, "utf8")).toBe('{"numStartups": 2}')
    expect(statSync(config).mode & 0o777).toBe(0o640)
    expect(readdirSync(configDir).sort()).toEqual([".claude.json", "backups"])
  })

  it.skipIf(process.platform === "win32")("restores a linked config file where it lives, keeping the link", async () => {
    const dotfiles = mkdtempSync(join(tmpdir(), "config-repair-dotfiles-"))
    try {
      const config = join(configDir, ".claude.json")
      const real = join(dotfiles, "claude.json")
      writeFileSync(real, '{"numStartups": 3,')
      rmSync(config)
      symlinkSync(real, config)
      const backup = join(backups, ".claude.json.backup.1763400000000")
      writeFileSync(backup, '{"numStartups": 2}')
      describeStartupFailure(startupFailure(configDir, backup), "detail")

      await restoreReportedConfig(config)

      expect(lstatSync(config).isSymbolicLink()).toBe(true)
      expect(readFileSync(real, "utf8")).toBe('{"numStartups": 2}')
      expect(readdirSync(dotfiles)).toEqual(["claude.json"])
    } finally {
      rmSync(dotfiles, { recursive: true, force: true })
    }
  })

  it("restores nothing a failure did not name, or that has no backup", async () => {
    await expect(restoreReportedConfig(join(configDir, ".claude.json"))).rejects.toMatchObject({ status: 404 })
    describeStartupFailure(startupFailure(configDir), "detail")
    await expect(restoreReportedConfig(join(configDir, ".claude.json"))).rejects.toMatchObject({ status: 404 })
  })

  it("restores only the global config file, and only from its own backups", async () => {
    const outside = mkdtempSync(join(tmpdir(), "config-repair-elsewhere-"))
    try {
      const stray = join(outside, ".claude.json.backup.1")
      writeFileSync(stray, "{}")
      describeStartupFailure(startupFailure(configDir, stray), "detail")
      await expect(restoreReportedConfig(join(configDir, ".claude.json"))).rejects.toMatchObject({ status: 403 })

      const project = join(outside, ".claude.json")
      describeStartupFailure({ ...startupFailure(outside, join(backups, ".claude.json.backup.1")), invalid_config_file: { path: project, is_global: false, backup_searched: false, backup_path: join(backups, ".claude.json.backup.1") } }, "detail")
      await expect(restoreReportedConfig(project)).rejects.toMatchObject({ status: 403 })
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
    expect(readFileSync(join(configDir, ".claude.json"), "utf8")).toBe('{"numStartups": 3,')
  })

  it("leaves the file alone when the backup does not parse either", async () => {
    const backup = join(backups, ".claude.json.backup.1763400000000")
    writeFileSync(backup, "{not json")
    describeStartupFailure(startupFailure(configDir, backup), "detail")

    await expect(restoreReportedConfig(join(configDir, ".claude.json"))).rejects.toMatchObject({ status: 422 })
    expect(readFileSync(join(configDir, ".claude.json"), "utf8")).toBe('{"numStartups": 3,')
  })
})

describe("a resume refused because the session was started in Code Mode", () => {
  // What Claude Code 2.1.326 answered a headless resume of a session carrying a `repl-mode` record.
  const sessionId = "5b0c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d"
  const cliText = `Failed to resume session: This session was started in Code Mode (experimental), which isn't available because for now it only works in the interactive terminal, so it can't be resumed here. Resume it in the terminal: CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude --resume ${sessionId}`
  const refusal = { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, errors: [cliText] }

  beforeEach(() => vi.stubEnv("COGPIT_AGENT_INSTANCE_ID", ""))
  afterEach(() => vi.unstubAllEnvs())

  it("says to continue in the terminal, with the CLI's own command", () => {
    expect(describeStartupFailure(refusal, cliText)).toBe([
      "This session was started in Code Mode, which can't run here now. Continue it in a terminal with Claude Code.",
      `Continue it in a terminal: CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude --resume ${sessionId}`,
      cliText,
    ].join("\n"))
  })

  it("builds the command when the CLI's text leaves it out", () => {
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which you chose not to turn on, so it can't be resumed."
    expect(describeStartupFailure({ ...refusal, errors: [text] }, text)?.split("\n")[1])
      .toBe(`Continue it in a terminal: CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude --resume ${sessionId}`)
  })

  it("points at the setting when 2.1.337 says only that the launch didn't ask for Code Mode", () => {
    // What Claude Code 2.1.337 answered a headless resume without the request in its settings.
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings (the Agent SDK's settings option)."
    expect(describeStartupFailure({ ...refusal, errors: [text], code_mode_refusal: "not_asked_headless" }, text)?.split("\n")[0])
      .toBe("This session was started in Code Mode. Turn on Code Mode in Settings to continue it here, or continue it in a terminal with Claude Code.")
  })

  it("points at the setting when a CLI that gives no reason names the settings", () => {
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings (the Agent SDK's settings option)."
    expect(describeStartupFailure({ ...refusal, errors: [text] }, text)?.split("\n")[0])
      .toBe("This session was started in Code Mode. Turn on Code Mode in Settings to continue it here, or continue it in a terminal with Claude Code.")
  })

  it("points at the setting when the flag reached the CLI some other way than the settings", () => {
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings (the Agent SDK's settings option)."
    expect(describeStartupFailure({ ...refusal, errors: [text], code_mode_refusal: "opt_in_refused_not_passed" }, text)?.split("\n")[0])
      .toBe("This session was started in Code Mode. Turn on Code Mode in Settings to continue it here, or continue it in a terminal with Claude Code.")
  })

  it("offers no terminal command inside an account's worker", () => {
    vi.stubEnv("COGPIT_AGENT_INSTANCE_ID", "work")
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings (the Agent SDK's settings option)."
    expect(describeStartupFailure({ ...refusal, errors: [text], code_mode_refusal: "not_asked_headless" }, text)).toBe([
      "This session was started in Code Mode. Turn on Code Mode in Settings to continue it here.",
      text,
    ].join("\n"))
    expect(describeStartupFailure({ ...refusal, errors: [text], code_mode_refusal: "opt_in_refused_model" }, text)?.split("\n")[0])
      .toBe("This session was started in Code Mode, which can't run here now.")
  })

  it("keeps the CLI's own reason when the setting would not help", () => {
    const text = "Failed to resume session: This session was started in Code Mode (experimental), which isn't available because for now it only works with Opus 5.5, Sonnet 5.5 and later models, so it can't be resumed."
    const message = describeStartupFailure({ ...refusal, errors: [text], code_mode_refusal: "opt_in_refused_model" }, text)!
    expect(message.split("\n")[0]).toBe("This session was started in Code Mode, which can't run here now. Continue it in a terminal with Claude Code.")
    expect(message.split("\n")[2]).toBe(text)
  })

  it("leaves a session that continued without Code Mode alone", () => {
    const notice = "This session was started in Code Mode (experimental), which isn't available where it runs now. It continues with the ordinary tools and stays out of Code Mode from now on."
    expect(describeStartupFailure({ ...refusal, errors: [notice] }, notice)).toBeNull()
  })
})
