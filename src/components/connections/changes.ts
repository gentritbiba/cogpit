import { useEffect } from "react"
import { useJsonResource, type JsonResource } from "@/hooks/useJsonResource"
import type { MyConnectionsResponse } from "../../../shared/contracts/connections"
import { MY_CONNECTIONS_PATH } from "./api"

const listeners = new Set<() => void>()

/** Someone connected, disconnected or changed a connection here: everything showing connections reads them again. */
export function announceConnectionsChanged(): void {
  for (const listener of listeners) listener()
}

/** A connections endpoint, read again after a change here and when the person comes back to the window. */
export function useConnectionsResource<T>(path: string): JsonResource<T> {
  const resource = useJsonResource<T>(path)
  const { refresh } = resource

  useEffect(() => {
    listeners.add(refresh)
    window.addEventListener("focus", refresh)
    return () => {
      listeners.delete(refresh)
      window.removeEventListener("focus", refresh)
    }
  }, [refresh])

  return resource
}

/** The caller's own connections, and whether they manage what there is to connect. */
export function useMyConnections(): JsonResource<MyConnectionsResponse> {
  return useConnectionsResource<MyConnectionsResponse>(MY_CONNECTIONS_PATH)
}
