import { useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { SectionHeading } from "@/components/stats/SectionHeading"
import type { Turn } from "../../../shared/session/types"
import { truncate } from "@/lib/format"
import { getUserMessageText } from "../../../shared/session/parser"
import { generatedPromptSummary } from "@/lib/userMessageContent"
import { splitMessageBatch } from "../../../shared/session/messageBatch"
import { useSessionNamer } from "@/hooks/useSessionNamer"
import { getTurnKey } from "@/components/stats/turnKey"
import { turnKeysOf } from "@/lib/timelineScroll/turnKeys"
import { Button } from "@/components/ui/button"

interface TurnNavigatorProps {
  turns: Turn[]
  onJumpToTurn?: (turnIndex: number, toolCallId?: string) => void
}

export function TurnNavigator({ turns, onJumpToTurn }: TurnNavigatorProps): React.JSX.Element | null {
  // By key: older turns arriving in front shift every index.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const keys = useMemo(() => turnKeysOf(turns), [turns])
  const nameOf = useSessionNamer()

  if (turns.length === 0) return null

  return (
    <section>
      <SectionHeading>Turns ({turns.length})</SectionHeading>
      <div className="max-h-[400px] overflow-y-auto">
        <div className="flex flex-col gap-0.5 pr-2">
          {turns.map((turn, i) => {
            const text = getUserMessageText(turn.userMessage)
            const messages = splitMessageBatch(text)
            const first = generatedPromptSummary(messages[0]!, nameOf) ?? messages[0]!
            const preview = messages.length > 1 ? `${messages.length} messages: ${first}` : first
            const isActive = activeKey === keys[i]
            return (
              <Button
                key={getTurnKey(turn, i)}
                type="button"
                variant="ghost"
                onClick={() => {
                  setActiveKey(keys[i])
                  onJumpToTurn?.(i)
                }}
                className={cn(
                  "group h-auto w-full justify-start gap-2 px-2 py-1.5 text-left font-normal",
                  isActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
              >
                <span className="mt-0.5 shrink-0 font-mono text-xs text-muted-foreground">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs">
                  {preview ? truncate(preview, 50) : "(no message)"}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {turn.toolCalls.length > 0 && (
                    <Badge
                      variant="secondary"
                      className="font-normal"
                    >
                      {turn.toolCalls.length}
                    </Badge>
                  )}
                </span>
              </Button>
            )
          })}
        </div>
      </div>
    </section>
  )
}
