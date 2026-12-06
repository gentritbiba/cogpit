import { BROWSER_CONTEXT_APPEND } from "../browser/agentContext"
import { agentBinInstalled, cogpitAgentEnv, browserShimInstalled } from "../browser/agentEnv"
import { NO_COGPIT_SESSION } from "../browser/paths"
import type { AgentConnections } from "../connections/launches"
import type { JsonObject } from "./codexAppServerProtocol"
import { threadConnections } from "./codexConnections"
import { MEDIA_CONTEXT_APPEND } from "./replyContext"

interface SessionConfigClient {
  call<T>(method: string, params?: unknown): Promise<T>
}

interface EffectiveConfig {
  mcp_servers?: Record<string, unknown> | null
  developer_instructions?: string | null
  shell_environment_policy?: { set?: { PATH?: string } }
}

/** The MCP servers the user and the project at `cwd` configured, by name. */
export async function configuredMcpServers(client: SessionConfigClient, cwd: string): Promise<string[]> {
  const { config } = await client.call<{ config: EffectiveConfig }>("config/read", { cwd })
  return Object.keys(config.mcp_servers ?? {})
}

/** Config overrides that give a Codex thread Cogpit's tools and guidance, and its connections. */
export async function codexSessionConfig(
  client: SessionConfigClient,
  cwd: string,
  sessionId = NO_COGPIT_SESSION,
  connections: AgentConnections | null = null,
): Promise<JsonObject> {
  const { config } = await client.call<{ config: EffectiveConfig }>("config/read", { cwd })
  const connected = connections ? threadConnections(connections, Object.keys(config.mcp_servers ?? {})) : {}
  // Setting developer_instructions replaces the user's own, so they lead.
  const developerInstructions = [
    config.developer_instructions,
    MEDIA_CONTEXT_APPEND,
    browserShimInstalled() ? BROWSER_CONTEXT_APPEND : null,
  ].filter(Boolean).join("\n\n")
  if (!agentBinInstalled()) return { ...connected, developer_instructions: developerInstructions }
  const env = cogpitAgentEnv({
    ...process.env,
    PATH: config.shell_environment_policy?.set?.PATH ?? process.env.PATH,
  }, sessionId)
  return {
    ...connected,
    // Explicit shell overrides are reapplied after Codex loads its shell snapshot.
    "shell_environment_policy.set.PATH": env.PATH!,
    "shell_environment_policy.set.COGPIT_SESSION_ID": sessionId,
    ...(env.COGPIT_PORT ? { "shell_environment_policy.set.COGPIT_PORT": env.COGPIT_PORT } : {}),
    developer_instructions: developerInstructions,
  }
}
