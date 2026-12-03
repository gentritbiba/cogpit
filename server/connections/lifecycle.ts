import { StoreLoadError } from "../lib/ownerOnlyStore"
import { useSessionRuntimes } from "./actors"
import { installConnectionsDirectory, type ConnectionsDirectory } from "./directory"
import { PERSONAL_CONNECTIONS } from "./personalDirectory"
import { runtimeOf } from "./runtime"
import { closeConnections, openConnections } from "./service"
import { closeConnectionStore, flushConnectionStore, initConnectionStore } from "./store"

/**
 * Open connections for the running edition, after it booted and before any
 * route or agent can reach them: its directory, or personal Cogpit's one
 * owner, and the store and vault where that directory keeps them. A store or
 * vault that exists but cannot be read stops boot where the directory requires
 * them; otherwise the server starts with connections closed, and the files
 * stay as they are.
 */
export async function startConnections(dataRoot: string, directory: ConnectionsDirectory | undefined): Promise<void> {
  const chosen = directory ?? PERSONAL_CONNECTIONS
  installConnectionsDirectory(chosen)
  useSessionRuntimes(runtimeOf)
  const { storage } = chosen
  const dir = storage.dir(dataRoot)
  try {
    await initConnectionStore(dir)
    await openConnections(dir)
  } catch (error) {
    if (storage.required) {
      throw error instanceof StoreLoadError && storage.help ? new StoreLoadError(error.path, error.problem, { cause: error.cause, help: storage.help }) : error
    }
    closeConnectionStore()
    await closeConnections()
    console.error("[connections] Connections could not open, so agents start without them until Cogpit restarts. Nothing was changed on disk:", error)
  }
}

/** Shutdown's: the store's pending writes land, then the vault closes. Safe to call twice. */
export async function stopConnections(): Promise<void> {
  await flushConnectionStore()
  await closeConnections()
}
