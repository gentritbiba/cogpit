import { connectionsForAgent, type AgentConnections } from "../connections/launches"
import type { JsonObject } from "./codexAppServerProtocol"
import { AgentRuntimeError } from "./runtimeTypes"

/** Cogpit's connections as Codex takes them: a thread's config overrides, or a process's `-c` flags. */

/** Codex gives up on a tool call after a minute unless told; a connection's may wait for someone to sign in or approve. */
const TOOL_TIMEOUT_SECONDS = 15 * 60
const BEARER_ENV = "COGPIT_CONNECTIONS_BEARER"

/**
 * Overrides merge into a server the user configured under the same name, so a
 * connection whose name is taken goes by another and the user's own is
 * switched off. `bearerConfig` is how the servers learn the bearer.
 */
function overrides(connections: AgentConnections, configured: readonly string[], bearerConfig: (server: string) => JsonObject): JsonObject {
  const taken = new Set(configured)
  const given = new Set(connections.servers.map(({ name }) => name))
  const config: JsonObject = connections.hostAccounts ? {} : { "features.apps": false }
  for (const name of configured) {
    if (!connections.hostServers || given.has(name)) config[`mcp_servers.${name}.enabled`] = false
  }
  for (const { name, url } of connections.servers) {
    let free = name
    while (taken.has(free)) free = `${free}-cogpit`
    taken.add(free)
    config[`mcp_servers.${free}.url`] = url
    Object.assign(config, bearerConfig(`mcp_servers.${free}`))
    config[`mcp_servers.${free}.tool_timeout_sec`] = TOOL_TIMEOUT_SECONDS
  }
  return config
}

/** For a thread, whose config reaches the app-server over its stdio. */
export function threadConnections(connections: AgentConnections, configured: readonly string[]): JsonObject {
  return overrides(connections, configured, (server) => ({ [`${server}.http_headers`]: { Authorization: `Bearer ${connections.bearer}` } }))
}

export interface ProcessConnections {
  args: string[]
  env: Record<string, string>
  bind(sessionId: string): void
}

const NONE: ProcessConnections = { args: [], env: {}, bind: () => {} }

/**
 * For a `codex exec` process, whose flags anyone on the host can read, so the
 * bearer travels in its environment. `configured` lists the host's servers,
 * and rejects when nothing can: a session that may not have them then does not
 * start.
 */
export async function processConnections(sessionId: string | null, configured: () => Promise<readonly string[]>): Promise<ProcessConnections> {
  const connections = connectionsForAgent("codex", sessionId)
  if (!connections) return NONE
  let names: readonly string[]
  try {
    names = await configured()
  } catch {
    throw new AgentRuntimeError(503, "CONNECTIONS_UNAVAILABLE", "Codex cannot list this computer's MCP servers, so this session cannot be held to the ones it may use. Update Codex and try again.")
  }
  const config = overrides(connections, names, (server) => ({ [`${server}.bearer_token_env_var`]: BEARER_ENV }))
  return {
    args: Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`]),
    env: connections.servers.length > 0 ? { [BEARER_ENV]: connections.bearer } : {},
    bind: (started) => connections.bind(started),
  }
}
