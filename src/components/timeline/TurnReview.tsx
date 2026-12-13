import { memo } from "react"
import { extractPullRequests } from "../../../shared/session/prLinks"
import { getCommandText } from "../../../shared/session/toolSummary"
import type { ToolCall, Turn } from "../../../shared/session/types"
import { toolCallFailed } from "@/lib/toolActivity"

const CHECK = /^(?:(?:bun|npm|yarn|pnpm)(?: run)? (?:test|lint|typecheck|check|build)(?=[: \t]|$)|cargo (?:test|check|clippy)|(?:npx |bunx )?(?:vitest|jest|tsc|eslint)|(?:python3? -m )?pytest|go test)\b/

export function checkResult(call: ToolCall) {
  const command = getCommandText(call.input).trim()
  if (!CHECK.test(command)) return null
  if (toolCallFailed(call)) return "failed"
  if (call.result === null || call.resultRef || call.awaitingReview || /[;&|\n]/.test(command)) return "unverified"
  if (/\b(?:exit(?:ed with)? code|exit status)[: ]+[1-9]|\b[1-9]\d* fail(?:ed)?\b|^FAIL\s/im.test(call.result)) return "failed"
  if (/\b(?:skipped all|all tests (?:were )?skipped|no tests found)\b/i.test(call.result)) return "skipped"
  if (/\b(?:running with session|command not found|cancelled)\b/i.test(call.result)) return "unverified"
  if (/\b(?:exit(?:ed with)? code|exit status)[: ]+0\b|\b[1-9]\d* (?:passed|pass)\b/i.test(call.result)) return "passed"
  return "unverified"
}

export const TurnReview = memo(function TurnReview({ turn, edited }: { turn: Turn; edited: boolean }) {
  const counts = { passed: 0, failed: 0, skipped: 0, unverified: 0 }
  const calls = [...turn.toolCalls, ...turn.subAgentActivity.flatMap((message) => message.toolCalls)]
  for (const call of calls) {
    const result = checkResult(call)
    if (result) counts[result]++
  }
  const prs = extractPullRequests([turn])
  const labels = Object.entries(counts).filter(([, count]) => count).map(([label, count]) => count + " " + label)
  if (!edited && !labels.length && !prs.length) return null
  return <div className="flex flex-wrap items-center gap-2 px-1 py-1 text-xs text-muted-foreground" aria-label="Turn review">
    <span className={counts.failed ? "text-destructive" : undefined}>
      {labels.length ? "Check commands · " + labels.join(" · ") : "No checks recorded"}
    </span>
    {prs.map((pr) => <a key={pr.url} href={pr.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
      {pr.repo} #{pr.number} ↗
    </a>)}
  </div>
})
