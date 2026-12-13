import { readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { codeModeResumeCommand } from "../../shared/session/agent-descriptors"
import { agentCodeModeOnlyMessage, agentConfigInvalidMessage, type InvalidAgentConfig } from "../../shared/session/agentFailures"
import { writeOwnerOnlyText } from "../atomicJsonFile"

/**
 * Claude Code refuses to start while its global config file is not valid JSON
 * (`config_file_invalid`, 2.1.318+), and names the file and a backup. Each
 * start that failed that way is remembered here, so the backup can be put back
 * from the error, and nothing a start did not name can be.
 */
const reported = new Map<string, InvalidAgentConfig>()

/**
 * Claude Code refuses to resume a session started in Code Mode (2.1.323+)
 * unless the launch turns Code Mode on, which Cogpit does only while its
 * setting is on. The refusal carries no reason code, only its text, which may
 * end on the command that resumes it in a terminal.
 */
const CODE_MODE_REFUSAL = /This session was started in Code Mode\b.*can't be resumed/
const CODE_MODE_COMMAND = /Resume it in the terminal: (.+)$/m

/** `code_mode_refusal` values meaning only that the launch didn't ask for Code Mode, which the setting does. */
const MISSING_REQUEST = new Set(["not_asked_headless", "opt_in_refused_not_passed"])

function describeCodeModeRefusal(result: Record<string, unknown>, detail: string): string | null {
  if (!CODE_MODE_REFUSAL.test(detail)) return null
  const sessionId = typeof result.session_id === "string" ? result.session_id : ""
  // An account's worker runs the CLI with that account's own home and binary, which no pasted command reproduces.
  const command = process.env.COGPIT_AGENT_INSTANCE_ID
    ? null
    : CODE_MODE_COMMAND.exec(detail)?.[1].trim() || codeModeResumeCommand("claude", sessionId)!
  // Older CLIs give no reason; only those that already take Code Mode from the settings name them.
  const why = typeof result.code_mode_refusal === "string" ? result.code_mode_refusal : undefined
  return agentCodeModeOnlyMessage("claude", command, detail, why === undefined ? detail.includes("--settings") : MISSING_REQUEST.has(why))
}

/** The plain-words message for a failed start a person can fix, or null for any other result. */
export function describeStartupFailure(result: Record<string, unknown>, detail: string): string | null {
  return describeInvalidConfig(result, detail) ?? describeCodeModeRefusal(result, detail)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalidConfigFileOf(result: Record<string, unknown>): InvalidAgentConfig | null {
  if (result.startup_failure_reason !== "config_file_invalid") return null
  const file = result.invalid_config_file
  if (!isRecord(file) || typeof file.path !== "string") return null
  return { path: file.path, backupPath: typeof file.backup_path === "string" ? file.backup_path : null }
}

/** The message for a start that failed over an invalid config file, which also remembers the file and its backup. */
function describeInvalidConfig(result: Record<string, unknown>, detail: string): string | null {
  const file = invalidConfigFileOf(result)
  if (!file) return null
  reported.set(file.path, file)
  return agentConfigInvalidMessage("claude", file, detail)
}

/** Where this server's Claude Code keeps its global config file and that file's backups. */
function claudeGlobalConfig(): { file: string; backups: string } {
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (configDir) return { file: join(resolve(configDir), ".claude.json"), backups: join(resolve(configDir), "backups") }
  return { file: join(homedir(), ".claude.json"), backups: join(homedir(), ".claude", "backups") }
}

export class ConfigRestoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/**
 * Copy the backup a failed start named over the config file it named. Only the
 * global config file and one of its own backups qualify, and only a backup
 * that parses: the CLI may name the newest backup even when none does. The
 * copy replaces the file whole, keeping its mode, and a linked file is
 * replaced where it lives.
 */
export async function restoreReportedConfig(path: string): Promise<InvalidAgentConfig & { backupPath: string }> {
  const file = reported.get(path)
  if (!file?.backupPath) throw new ConfigRestoreError(404, "No failed start named a backup for this file.")
  const { backupPath } = file
  const global = claudeGlobalConfig()
  const ownBackup = dirname(resolve(backupPath)) === global.backups && basename(backupPath).startsWith(".claude.json.backup.")
  if (resolve(file.path) !== global.file || !ownBackup) {
    throw new ConfigRestoreError(403, "Only Claude Code's own config file can be restored, from its own backups.")
  }
  let text: string
  let backup: unknown
  try {
    text = await readFile(backupPath, "utf8")
    backup = JSON.parse(text)
  } catch {
    throw new ConfigRestoreError(422, `The backup is not valid JSON either: ${backupPath}`)
  }
  if (!isRecord(backup)) throw new ConfigRestoreError(422, `The backup is not a config file: ${backupPath}`)
  const target = await realpath(file.path).catch(() => file.path)
  const mode = await stat(target).then(({ mode }) => mode & 0o777, () => 0o600)
  await writeOwnerOnlyText(target, text, mode)
  reported.delete(path)
  return { path: file.path, backupPath }
}
