/**
 * What Cogpit's Slack connection asks of a person's account: the user scopes
 * the tools of Slack's MCP server need. Core's preset reads it, and so does the
 * sign-in service (packages/auth-relay), which signs no one in for anything
 * else: one list, so the two cannot drift apart.
 */
export const SLACK_SCOPES = [
  "search:read.public", "search:read.private", "search:read.mpim", "search:read.im", "search:read.files", "search:read.users",
  "files:read", "files:write", "emoji:read", "chat:write",
  "channels:history", "groups:history", "im:history", "mpim:history",
  "channels:read", "channels:write", "groups:read", "groups:write", "im:read", "im:write", "mpim:read", "mpim:write",
  "reactions:read", "reactions:write", "canvases:read", "canvases:write",
  "users:read", "users:read.email", "lists:read", "lists:write",
] as const

export const SLACK_SCOPE_SET: ReadonlySet<string> = new Set(SLACK_SCOPES)

/** Slack writes a list of scopes with commas; Cogpit with spaces. */
export function splitSlackScopes(scope: string): string[] {
  return scope.split(/[ ,]/).filter((each) => each !== "")
}
