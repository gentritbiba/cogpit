import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { parse } from "smol-toml"
import type { AgentKind } from "../../shared/session/agent-descriptors"

/**
 * Whether the agent is configured to use a model provider other than its
 * vendor's, whose credentials its own sign-in status does not report.
 */
export async function usesOwnProvider(kind: AgentKind, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (kind !== "codex") return false
  const home = env.CODEX_HOME || join(homedir(), ".codex")
  try {
    const { model_provider: provider } = parse(await readFile(join(home, "config.toml"), "utf8"))
    return typeof provider === "string" && provider !== "openai"
  } catch {
    return false
  }
}
