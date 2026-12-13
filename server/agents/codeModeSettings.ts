import { readFileSync } from "node:fs"
import { descriptorFor } from "../../shared/session/agent-descriptors"
import { getConfig } from "../config"

/**
 * The machine's Code Mode setting. A provider-account worker reads its own
 * account's config, so it is handed the machine's config path and reads the
 * setting there at each launch, which keeps a change made while it runs.
 */
function codeModeOn(): boolean {
  const machineConfig = process.env.COGPIT_WORKER_MACHINE_CONFIG_PATH
  if (!machineConfig) return getConfig()?.codeMode === true
  try {
    return (JSON.parse(readFileSync(machineConfig, "utf8")) as { codeMode?: unknown }).codeMode === true
  } catch {
    return false
  }
}

/**
 * The `settings` layer that turns on Claude Code's Code Mode for a launch this
 * server makes, while the Code Mode setting is on. The CLI reads the request
 * only from the launch's settings (`env` there), never from the process
 * environment; a session it starts runs in Code Mode, and one it started in
 * Code Mode can only be resumed with it.
 */
export function codeModeSettings(): { env?: Record<string, string> } {
  const codeMode = descriptorFor("claude").cli.codeMode
  return codeMode && codeModeOn() ? { env: { ...codeMode.env } } : {}
}
