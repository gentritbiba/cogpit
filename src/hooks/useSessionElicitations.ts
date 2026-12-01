import { useCallback, useEffect, useState } from "react"
import { usePendingHumanInputOptional } from "@/contexts/PendingHumanInputContext"
import { authFetch } from "@/lib/auth"
import { useSessionListFilter } from "@/lib/sessionListFilter"
import type { AgentPromptsResponse, MissionControlElicitation } from "../../shared/contracts/agentPrompts"

const POLL_INTERVAL = 3_000
const NONE: readonly MissionControlElicitation[] = []

interface SessionElicitationsRead {
  requests: readonly MissionControlElicitation[]
  /** Reads them again now, after an answer. */
  refresh: () => void
}

/**
 * Everything a session waits on a person for, longest waiting first. The app's
 * own poll follows the session list's filter, so while one narrows the list
 * the open session is read on its own: a filter never hides what it waits for.
 */
export function useSessionElicitations(sessionId: string | null): SessionElicitationsRead {
  const input = usePendingHumanInputOptional()
  const narrowed = useSessionListFilter().key !== null
  const own = useUnfilteredElicitations(input && narrowed ? sessionId : null)
  const listed = sessionId === null ? undefined : input?.elicitationsBySession.get(sessionId)
  const requests = [...(narrowed ? own.requests : listed ?? NONE)].sort((a, b) => a.askedAt - b.askedAt)
  return { requests, refresh: own.refresh }
}

async function readElicitations(sessionId: string): Promise<readonly MissionControlElicitation[] | null> {
  try {
    const res = await authFetch("/api/agent-prompts")
    if (!res.ok) return null
    const { elicitationsBySession } = (await res.json()) as Partial<AgentPromptsResponse>
    return elicitationsBySession?.[sessionId] ?? NONE
  } catch {
    return null
  }
}

/** Null reads nothing. */
function useUnfilteredElicitations(sessionId: string | null): SessionElicitationsRead {
  const [read, setRead] = useState<{ sessionId: string; requests: readonly MissionControlElicitation[] } | null>(null)
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    if (sessionId === null) return
    let left = false
    const poll = async () => {
      if (document.visibilityState !== "visible") return
      const requests = await readElicitations(sessionId)
      if (requests && !left) setRead({ sessionId, requests })
    }
    void poll()
    const id = setInterval(() => void poll(), POLL_INTERVAL)
    document.addEventListener("visibilitychange", poll)
    return () => {
      left = true
      clearInterval(id)
      document.removeEventListener("visibilitychange", poll)
    }
  }, [sessionId, generation])

  const refresh = useCallback(() => setGeneration((value) => value + 1), [])
  return { requests: read && read.sessionId === sessionId ? read.requests : NONE, refresh }
}
