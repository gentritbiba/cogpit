import type { ReactNode } from "react"
import { ConversationActions } from "./ConversationActions"
import { BoardLine } from "./board/BoardLine"
import { useSessionInventoryOptional } from "@/contexts/SessionInventoryContext"

interface ConversationComposerProps {
  sessionId: string | null
  readOnly: boolean
  onOpen: (dirName: string, fileName: string) => void
  handoffAccount?: string
  handoffOpen: boolean
  onHandoffOpenChange: (open: boolean) => void
  children: ReactNode
}

export function ConversationComposer({ sessionId, readOnly, onOpen, handoffAccount, handoffOpen, onHandoffOpenChange, children }: ConversationComposerProps) {
  // A crew shares its lead's board; a session in none shows its own.
  const crewRootId = useSessionInventoryOptional()?.sessions.find((session) => session.sessionId === sessionId)?.crew?.rootId
  return <div className="flex flex-col gap-1 rounded-t-xl bg-canvas/95 pt-1.5">
    <BoardLine boardSessionId={crewRootId ?? sessionId} />
    {sessionId && !readOnly && <ConversationActions key={`actions:${sessionId}`} sessionId={sessionId} onOpen={onOpen} account={handoffAccount} open={handoffOpen} onOpenChange={onHandoffOpenChange} />}
    {children}
  </div>
}
