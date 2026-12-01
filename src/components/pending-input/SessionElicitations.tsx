import { usePendingHumanInputOptional } from "@/contexts/PendingHumanInputContext"
import { useSessionElicitations } from "@/hooks/useSessionElicitations"
import type { ElicitationAnswer } from "@/lib/agentPromptsApi"
import { ElicitationPrompt } from "./ElicitationPrompt"
import type { MissionControlElicitation } from "../../../shared/contracts/agentPrompts"

interface SessionElicitationsProps {
  sessionId: string | null
  /** A reader sees what the session waits for, without the controls. */
  canAnswer?: boolean
}

/** What services ask of the open session's people. Renders nothing until something does. */
export function SessionElicitations({ sessionId, canAnswer = false }: SessionElicitationsProps) {
  const input = usePendingHumanInputOptional()
  const { requests, onAnswered } = useSessionElicitations(sessionId)
  if (!input || requests.length === 0) return null

  const answer = async ({ sessionId: askedIn, requestId }: MissionControlElicitation, value: ElicitationAnswer) => {
    const result = await input.answerElicitation(askedIn, requestId, value)
    if (result.ok || result.gone) onAnswered(requestId)
  }

  return (
    <div className="flex max-h-[50dvh] flex-col gap-2 overflow-y-auto px-3 py-2">
      {requests.map((request) => (
        // The card's own tint is translucent, and the chat scrolls behind it.
        <div key={request.requestId} className="rounded-lg bg-background">
          <ElicitationPrompt
            request={request}
            responding={input.responding.has(request.requestId)}
            onAnswer={canAnswer ? (_requestId, value) => void answer(request, value) : undefined}
          />
        </div>
      ))}
    </div>
  )
}
