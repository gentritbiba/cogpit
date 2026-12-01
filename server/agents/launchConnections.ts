import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk"
import { connectionsForAgent, type AgentConnections } from "../edition"

/** Long enough for someone to sign in or approve before the tool call goes on. */
const TOOL_TIMEOUT_MS = 15 * 60_000
const BEARER_ENV = "COGPIT_CONNECTIONS_BEARER"

/** The edition's connections for a session's process. */
export function connectionsOf(sessionId: string): AgentConnections | null {
  return connectionsForAgent("claude", sessionId)
}

/**
 * The MCP servers a process is handed: the ones picked for the session, unless
 * it may only have the edition's, then the edition's, which win a shared name.
 * `onCommandLine`: the process gets them as an argument, which anyone on the
 * host can read, so the bearer goes in its environment instead.
 */
export function withConnections(
  picked: Record<string, McpServerConfig> | null,
  connections: AgentConnections | null,
  onCommandLine: boolean,
): Record<string, McpServerConfig> {
  const bearer = onCommandLine ? `\${${BEARER_ENV}}` : connections?.bearer
  return {
    ...(connections && !connections.hostServers ? null : picked),
    ...Object.fromEntries((connections?.servers ?? []).map(({ name, url }) => (
      [name, { type: "http", url, headers: { Authorization: `Bearer ${bearer}` }, timeout: TOOL_TIMEOUT_MS } satisfies McpServerConfig]
    ))),
  }
}

/** What a process needs in its environment for `withConnections` to reach its servers. */
export function connectionEnv(connections: AgentConnections | null, onCommandLine: boolean): Record<string, string> {
  return connections && connections.servers.length > 0 && onCommandLine ? { [BEARER_ENV]: connections.bearer } : {}
}

interface LaunchedProcess {
  sessionId: string
  running: boolean
  backgroundAgents: ReadonlySet<string>
  connections: AgentConnections | null
}

/**
 * Whether the next message should start a fresh process: the edition's
 * connections changed since this one was launched, and nothing is at work in
 * it. A process can neither be given new host limits nor be counted on to have
 * connected new servers before it reads the message.
 */
export function hasOutdatedConnections(launched: LaunchedProcess): boolean {
  if (connectionsOf(launched.sessionId)?.revision === launched.connections?.revision) return false
  return !launched.running && launched.backgroundAgents.size === 0
}

/** The launch options that keep the host's own MCP servers and account connectors from a process that may not have them. */
export function hostLimits(connections: AgentConnections | null): { options: Pick<Options, "strictMcpConfig">; settings: { disableClaudeAiConnectors?: true } } {
  return {
    options: connections && !connections.hostServers ? { strictMcpConfig: true } : {},
    settings: connections && !connections.hostAccounts ? { disableClaudeAiConnectors: true } : {},
  }
}
