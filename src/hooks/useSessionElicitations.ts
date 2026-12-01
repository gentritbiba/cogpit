import { useCallback, useEffect, useState } from "react"
import { usePendingHumanInputOptional } from "@/contexts/PendingHumanInputContext"
import { authFetch } from "@/lib/auth"
import { useSessionListFilter } from "@/lib/sessionListFilter"
import type { AgentPromptsResponse, MissionControlElicitation } from "../../shared/contracts/agentPrompts"

const POLL_INTERVAL = 3_000
const NONE: readonly MissionControlElicitation[] = []

interface SessionElicitationsRead {
  requests: readonly MissionControlElicitation[]
  /** Drops a request that was answered, before the server is next asked. */
  onAnswered: (requestId: string) => void
}

/**
 * Everything a session waits on a person for, longest waiting first. The app's
 * own poll follows the session list's filter, so while one narrows the list
 * the open session is read on its own: a filter never hides what it waits for.
 */
export function useSessionElicitations(sessionId: string | null): SessionElicitationsRead {
  const input = usePendingHumanInputOptional()
  const narrowed = useSessionListFilter().key !== null
  const own = useOwnElicitations(input && narrowed ? sessionId : null)
  const listed = sessionId === null ? undefined : input?.elicitationsBySession.get(sessionId)
  const requests = [...(narrowed ? own.requests : listed ?? NONE)].sort((a, b) => a.askedAt - b.askedAt)
  return { requests, onAnswered: own.onAnswered }
}

async function readElicitations(sessionId: string, signal: AbortSignal): Promise<readonly MissionControlElicitation[] | null> {
  try {
    const res = await authFetch(`/api/agent-prompts?sessionId=${encodeURIComponent(sessionId)}`, { signal })
    if (!res.ok) return null
    const { elicitationsBySession } = (await res.json()) as Partial<AgentPromptsResponse>
    return elicitationsBySession?.[sessionId] ?? NONE
  } catch {
    return null
  }
}

/** One session's requests, whatever filters its list. Null reads nothing. */
function useOwnElicitations(sessionId: string | null): SessionElicitationsRead {
  const [read, setRead] = useState<{ sessionId: string; requests: readonly MissionControlElicitation[] } | null>(null)
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    if (sessionId === null) return
    const controller = new AbortController()
    let asked = 0
    let shown = 0
    const poll = async () => {
      if (document.visibilityState !== "visible") return
      const turn = ++asked
      const requests = await readElicitations(sessionId, controller.signal)
      // Reads can overtake each other, and only a newer one than the last shown says anything new.
      if (!requests || controller.signal.aborted || turn < shown) return
      shown = turn
      setRead({ sessionId, requests })
    }
    void poll()
    const id = setInterval(() => void poll(), POLL_INTERVAL)
    document.addEventListener("visibilitychange", poll)
    return () => {
      controller.abort()
      clearInterval(id)
      document.removeEventListener("visibilitychange", poll)
    }
  }, [sessionId, generation])

  const onAnswered = useCallback((requestId: string) => {
    setRead((current) => current && {
      ...current,
      requests: current.requests.filter((request) => request.requestId !== requestId),
    })
    // Starts over, so a read from before the answer cannot bring the request back.
    setGeneration((value) => value + 1)
  }, [])
  return { requests: read && read.sessionId === sessionId ? read.requests : NONE, onAnswered }
}
