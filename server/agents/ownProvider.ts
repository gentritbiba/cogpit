import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AgentKind } from "../../shared/session/agent-descriptors"

/** The top-level `model_provider` of a Codex config, where no table has begun yet. */
function configuredProvider(toml: string): string | null {
  for (const line of toml.split("\n")) {
    if (/^\s*\[/.test(line)) return null
    const match = /^\s*model_provider\s*=\s*["']([^"']+)["']/.exec(line)
    if (match) return match[1]!
  }
  return null
}

/**
 * Whether the agent is configured to use a model provider other than its
 * vendor's, whose credentials its own sign-in status does not report.
 */
export async function usesOwnProvider(kind: AgentKind, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (kind !== "codex") return false
  const home = env.CODEX_HOME || join(homedir(), ".codex")
  const provider = await readFile(join(home, "config.toml"), "utf8").then(configuredProvider, () => null)
  return provider !== null && provider !== "openai"
}
