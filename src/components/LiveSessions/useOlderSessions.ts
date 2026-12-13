import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { authFetch } from "@/lib/auth"
import { activeSessionsUrl, type ListFilter } from "@/lib/sessionListFilter"
import { learnListedAccess, onListsStale, sessionAccessTicket } from "@/lib/sessionAccess"

import type { ActiveSessionInfo } from "./types"

/** What to load more of: every project, or the directories behind one of them. */
export interface OlderSessionsTarget {
  key: string
  dirNames?: readonly string[]
}

interface OlderState {
  key: string | null
  sessions: ActiveSessionInfo[]
  loading: boolean
  loaded: boolean
  error?: boolean
  next?: number
}

const EMPTY: OlderState = { key: null, sessions: [], loading: false, loaded: false }

function queriesFor(target: OlderSessionsTarget, includeArchived: boolean): URLSearchParams[] {
  const queries = target.dirNames
    ? target.dirNames.map((dirName) => new URLSearchParams({ project: dirName, limit: "200" }))
    : [new URLSearchParams({ limit: "200", offset: "0" })]
  if (includeArchived) for (const query of queries) query.set("archived", "include")
  return queries
}

export function useOlderSessions(
  target: OlderSessionsTarget | null,
  includeArchived: boolean,
  filter: ListFilter,
) {
  const key = target ? `${includeArchived ? "a" : "l"}:${filter.key ?? ""}:${target.key}:${JSON.stringify(target.dirNames)}` : null
  const [state, setState] = useState<OlderState>(EMPTY)
  const current = state.key === key ? state : EMPTY

  const version = useRef(0)
  const fetchPage = useCallback(async (offset: number) => {
    if (key === null || !target) return
    const ticket = ++version.current
    setState((prev) => ({ ...(prev.key === key ? prev : EMPTY), key, loading: true, error: false }))
    const accessTicket = sessionAccessTicket()
    try {
      let next: number | undefined
      const lists = await Promise.all(queriesFor(target, includeArchived).map(async (params) => {
        if (offset) params.set("offset", String(offset))
        const response = await authFetch(activeSessionsUrl(params, filter))
        if (!response.ok) throw new Error(`Could not load older sessions (${response.status})`)
        const more = Number(response.headers?.get("X-Cogpit-Next-Offset"))
        if (more > offset) next = more
        const body: unknown = await response.json()
        return Array.isArray(body) ? body as ActiveSessionInfo[] : []
      }))
      if (ticket !== version.current) return
      const sessions = lists.flat()
      learnListedAccess(sessions, accessTicket)
      setState((prev) => prev.key === key ? {
        key, sessions: offset ? [...prev.sessions, ...sessions] : sessions, next, loading: false, loaded: true,
      } : prev)
    } catch (err) {
      if (ticket !== version.current) return
      setState((prev) => prev.key === key ? { ...prev, error: true, loading: false } : prev)
      toast.error(err instanceof Error ? err.message : "Could not load older sessions")
    }
  }, [key, target, includeArchived, filter])

  const { loaded, next } = current
  useEffect(() => {
    if (loaded) return onListsStale(() => void fetchPage(0))
  }, [loaded, fetchPage])
  const load = useCallback(() => fetchPage(next ?? 0), [fetchPage, next])
  return { ...current, load }
}
