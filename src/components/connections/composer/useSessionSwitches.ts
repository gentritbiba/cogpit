import { useRef, useState } from "react"
import { toast } from "sonner"
import type { SessionConnection, SessionConnectionsResponse } from "../../../../shared/contracts/connections"
import type { JsonResource } from "@/hooks/useJsonResource"
import { switchSessionConnection } from "../api"

function withSwitch(connections: readonly SessionConnection[], id: string, on: boolean): SessionConnection[] {
  return connections.map((connection) => (connection.id === id ? { ...connection, on } : connection))
}

/**
 * A session's connections as the person last switched them. Each connection's
 * switches are sent one after another and its answer settles only itself, so
 * answers that overtake each other cannot undo a choice; one the server
 * refuses goes back to what the server last said. Mounted per session.
 */
export function useSessionSwitches(sessionId: string | null, { data, replace }: JsonResource<SessionConnectionsResponse>) {
  // What was chosen and the server has not settled yet, with a copy to render from.
  const chosen = useRef(new Map<string, boolean>())
  const [shown, setShown] = useState<ReadonlyMap<string, boolean>>(new Map())
  const sending = useRef(new Set<string>())

  function choose(id: string, on: boolean | null) {
    if (on === null) chosen.current.delete(id)
    else chosen.current.set(id, on)
    setShown(new Map(chosen.current))
  }

  /** Sends what is chosen for one connection until the server has heard the latest of it. */
  async function send(session: string, id: string) {
    for (let on = chosen.current.get(id); on !== undefined; on = chosen.current.get(id)) {
      const sent = on
      const result = await switchSessionConnection({ sessionId: session, connectorId: id, on: sent })
      if (result.ok) {
        const answered = result.value.connections.find((connection) => connection.id === id)?.on ?? sent
        replace((current) => ({ ...current, connections: withSwitch(current.connections, id, answered) }))
      }
      // Chosen again meanwhile: that is what counts now, whatever became of this one.
      if (chosen.current.get(id) !== sent) continue
      choose(id, null)
      if (!result.ok) toast.error(result.error)
    }
  }

  function change(id: string, on: boolean) {
    if (sessionId === null) return
    choose(id, on)
    if (sending.current.has(id)) return
    sending.current.add(id)
    void send(sessionId, id).finally(() => sending.current.delete(id))
  }

  let connections = data?.connections ?? []
  for (const [id, on] of shown) connections = withSwitch(connections, id, on)
  return { connections, change }
}
