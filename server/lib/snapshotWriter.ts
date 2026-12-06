import { writeOwnerOnlyText, type OwnerOnlyWriteOptions } from "../atomicJsonFile"
import { listenerSet } from "./listenerSet"
import { serialQueue } from "./serialQueue"
import { sha256Hex } from "./sha256"
import type { OpenedStore } from "./ownerOnlyStore"

const RETRY_BASE_MS = 1_000
const RETRY_CAP_MS = 30_000

export interface PendingChange {
  /** The whole file, the change included. */
  content: string
  /** Puts the change into memory once `content` is on disk; may throw to refuse it. */
  apply: () => void
}

export interface SnapshotWriter {
  readonly attached: boolean
  /** Point at the file memory was just loaded from (null detaches) and forget any pending retry. */
  attach(file: Pick<OpenedStore, "path" | "sha256"> | null): void
  /** Run `operation` in turn with every write. */
  run<T>(operation: () => Promise<T>): Promise<T>
  /** Memory changed: write the snapshot. Resolves once this attempt settles; a failure keeps retrying. */
  changed(): Promise<void>
  /** Write the snapshot if memory is ahead of the file. Same settling rule as `changed`. */
  flush(): Promise<void>
  /**
   * Write first, apply after. `prepare` runs in turn with every write; null
   * means nothing to do. Resolves whether a change was applied; rejects on a
   * failed write with memory untouched.
   */
  writeAhead(prepare: () => PendingChange | null): Promise<boolean>
  /** Fired after every successful write with the sha256 of the bytes written. */
  onCommit(listener: (sha256: string) => void): () => void
  /**
   * sha256 of the bytes memory was last loaded from or written as; null when
   * there was no file. Never read from disk again: a file swapped after the
   * load is not what the store holds.
   */
  loadedHash(): string | null
  /** When memory got ahead of a file that could not be written, until a write lands; null while none fails. */
  failingSince(): number | null
  /** Once any write under way settled, point at no file: nothing is written after, a pending retry included. */
  detach(): Promise<void>
  reset(): void
}

/** What an integrity check reads from a store: its file name, each committed write's hash, and the hash of what it holds. */
export interface StoreCommits extends Pick<SnapshotWriter, "onCommit" | "loadedHash"> {
  readonly name: string
  /** The log cannot vouch for what the store loaded. Absent for a store an admin can look over instead. */
  distrusted?(): void
}

/** A store its snapshot writer keeps, as a health report reads it too. */
export interface WrittenStore extends StoreCommits, Pick<SnapshotWriter, "failingSince"> {}

/**
 * One owner-only (0600) snapshot file, written one at a time and, unless
 * `durable` is false, on the disk before a write counts. Both durability
 * directions: `writeAhead` for a change that must not take effect before it is
 * written, `changed` for one already applied to memory. A failed `changed`
 * write is retried with backoff (1 s, 2 s, 4 s … capped at 30 s) until one
 * lands; every write carries the whole snapshot, so any success supersedes the
 * pending retry. Each outage is logged once.
 */
export function createSnapshotWriter(
  name: string,
  snapshot: () => string,
  { durable = true }: OwnerOnlyWriteOptions = {},
): SnapshotWriter {
  const queue = serialQueue()
  const commits = listenerSet<string>((error) => {
    console.error(`[store] A ${name} commit listener failed:`, error)
  })
  let path: string | null = null
  let held: string | null = null
  // Bumped on every change to memory; the file holds `persistedVersion`.
  let version = 0
  let persistedVersion = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0
  let failingSince: number | null = null

  function requirePath(): string {
    if (!path) throw new Error(`The ${name} is not initialized`)
    return path
  }

  function stopRetrying(): void {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    retryAttempt = 0
  }

  async function write(content: string): Promise<void> {
    await writeOwnerOnlyText(requirePath(), content, 0o600, { durable })
    stopRetrying()
    if (failingSince !== null) {
      failingSince = null
      console.warn(`[store] The ${name} is written again`)
    }
    held = sha256Hex(content)
    commits.emit(held)
  }

  function retryLater(error: unknown): void {
    if (failingSince === null) {
      failingSince = Date.now()
      console.error(`[store] Could not write the ${name}; retrying until it lands:`, error)
    }
    if (retryTimer || !path) return
    const delay = Math.min(RETRY_BASE_MS * 2 ** retryAttempt, RETRY_CAP_MS)
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      void flush()
    }, delay)
    retryTimer.unref?.()
  }

  function flush(): Promise<void> {
    return queue.run(async () => {
      if (!path || persistedVersion === version) return
      const target = version
      await write(snapshot())
      persistedVersion = target
    }).catch(retryLater)
  }

  function attach(file: Pick<OpenedStore, "path" | "sha256"> | null): void {
    stopRetrying()
    path = file?.path ?? null
    held = file?.sha256 ?? null
    version = 0
    persistedVersion = 0
    failingSince = null
  }

  return {
    get attached() {
      return path !== null
    },
    attach,
    run: (operation) => queue.run(operation),
    changed() {
      version += 1
      return flush()
    },
    flush,
    writeAhead(prepare) {
      return queue.run(async () => {
        const change = prepare()
        if (!change) return false
        const base = version
        await write(change.content)
        try {
          change.apply()
        } catch (error) {
          // The file now holds a change memory refused: rewrite it from memory.
          persistedVersion = -1
          void flush()
          throw error
        }
        version += 1
        // The file matches memory only if nothing else changed during the write.
        if (version === base + 1) persistedVersion = version
        return true
      })
    },
    onCommit: (listener) => commits.add(listener),
    loadedHash: () => held,
    failingSince: () => failingSince,
    detach: () => queue.run(async () => attach(null)),
    reset() {
      queue.reset()
      attach(null)
    },
  }
}
