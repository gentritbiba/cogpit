import { ensureOwnerOnlyDir, StoreLoadError } from "../lib/ownerOnlyStore"
import { serialQueue, type SerialQueue } from "../lib/serialQueue"
import { acquireDirectoryLock, DirectoryHeldError, type DirectoryLock, type LockedDirectory } from "../plugins/lock"
import { useSessionRuntimes } from "./actors"
import { installConnectionsDirectory, type ConnectionsDirectory } from "./directory"
import { PERSONAL_CONNECTIONS } from "./personalDirectory"
import { runtimeOf } from "./runtime"
import { closeConnections, openConnections } from "./service"
import { closeHostToAgents, detachConnectionStore, flushConnectionStore, initConnectionStore } from "./store"

const UNREADABLE = "Connections could not open. Your sign-ins are kept; see the log."
const IN_USE = "Connections are open in another Cogpit that uses the same data folder. Quit that one, then restart this Cogpit."

/** One server at a time keeps the store and the vault: each holds them in memory and writes them whole. */
const LOCK: LockedDirectory = { name: "Connections", lockName: "connections.lock", ownerName: "connections-owner.json" }

let lock: DirectoryLock | null = null
let closedBecause = UNREADABLE

/**
 * One per process, whichever copy of this module asks: a Vite config reload
 * loads a fresh bundle of the server, whose replacement starts before the old
 * server's stop runs, and only the copy that opened connections can close them.
 */
interface Lifecycle {
  /** Starts and stops, one at a time. */
  readonly queue: SerialQueue
  /** Counts starts, so a stop leaves what a later start opened alone. */
  generation: number
  /** Closes what the latest start opened, through the copy of this module that opened it. */
  stopOpen: (() => Promise<void>) | null
}

const LIFECYCLE = Symbol.for("cogpit.connections.lifecycle")
const shared = ((globalThis as { [LIFECYCLE]?: Lifecycle })[LIFECYCLE] ??= { queue: serialQueue(), generation: 0, stopOpen: null })

/** Why connections are closed, in a sentence for whoever wanted to use them. */
export function connectionsClosedMessage(): string {
  return closedBecause
}

/**
 * Open connections for the running edition, after it booted and before any
 * route or agent can reach them: its directory, or personal Cogpit's one
 * owner, and the store and vault where that directory keeps them, held for
 * this server alone. Where another live server holds them, this one starts
 * with connections closed, and agents keep none of the host's own accounts and
 * MCP servers. A store, vault or lock that cannot be opened stops boot where
 * the directory requires them; otherwise the server starts with connections
 * closed, and the files stay as they are. Whatever this process opened before
 * is closed first. Resolves to what stops these, and nothing a later start opens.
 */
export function startConnections(dataRoot: string, directory: ConnectionsDirectory | undefined): Promise<() => Promise<void>> {
  return shared.queue.run(async () => {
    await closeLatest()
    const opened = ++shared.generation
    await openFor(dataRoot, directory)
    shared.stopOpen = stopOpen
    return () => stopConnections(opened)
  })
}

async function closeLatest(): Promise<void> {
  const stop = shared.stopOpen
  shared.stopOpen = null
  await stop?.()
}

async function openFor(dataRoot: string, directory: ConnectionsDirectory | undefined): Promise<void> {
  const chosen = directory ?? PERSONAL_CONNECTIONS
  installConnectionsDirectory(chosen)
  useSessionRuntimes(runtimeOf)
  closedBecause = UNREADABLE
  const { storage } = chosen
  const dir = storage.dir(dataRoot)
  try {
    await ensureOwnerOnlyDir(dir)
    lock = await acquireDirectoryLock(dir, LOCK, (reason) => {
      closedBecause = IN_USE
      closeHostToAgents()
      void detachConnectionStore()
      void closeConnections()
      console.error("[connections] Another process took connections over; they are closed here:", reason)
    })
  } catch (error) {
    closeHostToAgents()
    if (!(error instanceof DirectoryHeldError)) return couldNotOpen(error, storage)
    // The other server may change what the host allows at any time, so nothing here reads it.
    closedBecause = IN_USE
    console.error("[connections] Connections are kept by another process, so agents start without them here:", error)
    return
  }
  try {
    await initConnectionStore(dir)
    await openConnections(dir)
  } catch (error) {
    await couldNotOpen(error, storage)
  }
}

/** Fails boot where the directory requires its store; otherwise leaves connections closed and every file as it was. */
async function couldNotOpen(error: unknown, storage: ConnectionsDirectory["storage"]): Promise<void> {
  if (storage.required) {
    await releaseLock()
    throw error instanceof StoreLoadError && storage.help ? new StoreLoadError(error.path, error.problem, { cause: error.cause, help: storage.help }) : error
  }
  await detachConnectionStore()
  await closeConnections()
  console.error("[connections] Connections could not open, so agents start without them until Cogpit restarts. Nothing was changed on disk:", error)
}

async function releaseLock(): Promise<void> {
  const held = lock
  lock = null
  await held?.release().catch((error: unknown) => console.error("[connections] Could not let go of the connections directory:", error))
}

/**
 * Shutdown's: the vault closes and the store's pending writes land or are
 * dropped, then the directory is free. Stops the start `opened` counts, by
 * default the latest; safe to call twice.
 */
export function stopConnections(opened = shared.generation): Promise<void> {
  return shared.queue.run(async () => {
    if (opened === shared.generation) await closeLatest()
  })
}

async function stopOpen(): Promise<void> {
  const closing = closeConnections()
  await flushConnectionStore()
  // A write that failed retries on a timer, which must not outlive the lock.
  await detachConnectionStore()
  await closing
  await releaseLock()
}
