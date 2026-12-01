import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk"
import { connectionsForAgent, type AgentConnections } from "../edition"

/** Long enough for someone to sign in or approve before the tool call goes on. */
const TOOL_TIMEOUT_MS = 15 * 60_000

/** The edition's connections for a session's process. */
export function connectionsOf(sessionId: string): AgentConnections | null {
  return connectionsForAgent("claude", sessionId)
}

/** The MCP servers a process is handed: the ones picked for the session, then the edition's, which win a shared name. */
export function withConnections(picked: Record<string, McpServerConfig> | null, connections: AgentConnections | null): Record<string, McpServerConfig> {
  return {
    ...picked,
    ...Object.fromEntries((connections?.servers ?? []).map(({ name, url, headers }) => (
      [name, { type: "http", url, headers: { ...headers }, timeout: TOOL_TIMEOUT_MS } satisfies McpServerConfig]
    ))),
  }
}

/** The launch options that keep the host's own MCP servers and account connectors from a process that may not have them. */
export function hostLimits(connections: AgentConnections | null): { options: Pick<Options, "strictMcpConfig">; settings: { disableClaudeAiConnectors?: true } } {
  return {
    options: connections && !connections.hostServers ? { strictMcpConfig: true } : {},
    settings: connections && !connections.hostAccounts ? { disableClaudeAiConnectors: true } : {},
  }
}
