import { BROWSER_CONTEXT_APPEND } from "../browser/agentContext"
import { agentBinInstalled, cogpitAgentEnv, browserShimInstalled } from "../browser/agentEnv"
import { NO_COGPIT_SESSION } from "../browser/paths"
import type { AgentConnections } from "../edition"
import type { JsonObject } from "./codexAppServerProtocol"
import { MEDIA_CONTEXT_APPEND } from "./replyContext"

interface SessionConfigClient {
  call<T>(method: string, params?: unknown): Promise<T>
}

interface EffectiveConfig {
  mcp_servers?: Record<string, unknown> | null
  developer_instructions?: string | null
  shell_environment_policy?: { set?: { PATH?: string } }
}

/** Codex gives up on a tool call after a minute unless told; a connection's may wait for someone to sign in or approve. */
const CONNECTION_TOOL_TIMEOUT_SECONDS = 15 * 60

/**
 * The edition's connections as thread config. Overrides merge into a server
 * the user configured under the same name, so a connection whose name is taken
 * goes by another and the user's own is switched off for the thread.
 */
export function codexConnectionsConfig(connections: AgentConnections, configured: readonly string[]): JsonObject {
  const taken = new Set(configured)
  const given = new Set(connections.servers.map(({ name }) => name))
  const config: JsonObject = connections.hostAccounts ? {} : { "features.apps": false }
  for (const name of configured) {
    if (!connections.hostServers || given.has(name)) config[`mcp_servers.${name}.enabled`] = false
  }
  for (const { name, url, headers } of connections.servers) {
    let free = name
    while (taken.has(free)) free = `${free}-cogpit`
    taken.add(free)
    config[`mcp_servers.${free}.url`] = url
    config[`mcp_servers.${free}.http_headers`] = { ...headers }
    config[`mcp_servers.${free}.tool_timeout_sec`] = CONNECTION_TOOL_TIMEOUT_SECONDS
  }
  return config
}

/** Config overrides that give a Codex thread Cogpit's tools and guidance, and the edition's connections. */
export async function codexSessionConfig(
  client: SessionConfigClient,
  cwd: string,
  sessionId = NO_COGPIT_SESSION,
  connections: AgentConnections | null = null,
): Promise<JsonObject> {
  const { config } = await client.call<{ config: EffectiveConfig }>("config/read", { cwd })
  const connected = connections ? codexConnectionsConfig(connections, Object.keys(config.mcp_servers ?? {})) : {}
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
