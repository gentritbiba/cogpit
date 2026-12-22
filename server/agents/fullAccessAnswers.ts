import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk"

/** Claude Code names the folder itself: `/`, the home or working directory, a mounted drive. */
const NAMED_TARGET_RE = /^Dangerous rm(?:dir)? operation on (?!possibly-empty variable path|statically-unresolvable target)/
const REMOVES_RE = /\brm(?:dir)?\b/

/**
 * Cogpit's answer to a Bash ask in a session with full access, or null when a
 * person has to give it. Even then Claude Code asks about a command it cannot
 * check for a dangerous `rm`. One that removes nothing is allowed. One that
 * does goes back to the agent, since a variable that turns out empty can make
 * the target `/`; `returned` holds those, and the same command again is asked.
 */
export function answerWithFullAccess(
  toolName: string,
  input: Record<string, unknown>,
  { decisionReason = "", defaultToNo, autoModeUnchecked, matchedAskRule }: Pick<Parameters<CanUseTool>[2], "decisionReason" | "defaultToNo" | "autoModeUnchecked" | "matchedAskRule">,
  returned: Set<string>,
): PermissionResult | null {
  const { command } = input
  if (toolName !== "Bash" || typeof command !== "string") return null
  if (defaultToNo || autoModeUnchecked || matchedAskRule || NAMED_TARGET_RE.test(decisionReason)) return null
  if (!REMOVES_RE.test(command)) return { behavior: "allow", updatedInput: input }
  if (returned.has(command)) return null
  returned.add(command)
  return {
    behavior: "deny",
    message: [
      "Nothing ran. Cogpit sent this back, not the user: the command removes files and Claude Code could not check which ones.",
      decisionReason,
      "Run it again so the target is clear: use a literal path, or write each variable in it as \"${NAME:?}\", which stops the command when it is empty. Sent again unchanged, it waits for the user.",
    ].filter(Boolean).join("\n"),
  }
}
