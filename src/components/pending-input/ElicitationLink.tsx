import { useState } from "react"
import { ExternalLink } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/Spinner"
import type { ElicitationAnswer } from "@/lib/agentPromptsApi"
import type { MissionControlElicitation } from "../../../shared/contracts/agentPrompts"

interface ElicitationLinkProps {
  request: MissionControlElicitation
  url: string
  responding: boolean
  onAnswer: (requestId: string, answer: ElicitationAnswer) => void
}

/** Opens the link a request asks for. Opening it is the answer, unless the request stays open until its work is done. */
export function ElicitationLink({ request, url, responding, onAnswer }: ElicitationLinkProps) {
  const [opened, setOpened] = useState(false)
  const waiting = opened && request.staysOpen

  function open() {
    window.open(url, "_blank", "noopener,noreferrer")
    setOpened(true)
    if (!request.staysOpen) onAnswer(request.requestId, { action: "accept" })
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {waiting ? (
        <>
          <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-3.5" />
            Waiting for you to finish…
          </span>
          <Button variant="outline" size="sm" disabled={responding} onClick={open}>
            Open again
            <ExternalLink data-icon="inline-end" />
          </Button>
        </>
      ) : (
        <Button size="sm" disabled={responding} onClick={open}>
          {request.acceptLabel ?? "Open link"}
          <ExternalLink data-icon="inline-end" />
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        disabled={responding}
        onClick={() => onAnswer(request.requestId, { action: "decline" })}
      >
        {request.declineLabel ?? "Decline"}
      </Button>
    </div>
  )
}
