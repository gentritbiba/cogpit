import { join } from "node:path"
import { getDataRoot } from "../config"
import { OrchestrationStore } from "./store"

let current: { root: string; store: OrchestrationStore } | undefined
let pruning: ReturnType<typeof setTimeout> | undefined
const disposers = new Set<() => void>()
export function beforeOrchestrationClose(dispose: () => void): () => void { disposers.add(dispose); return () => disposers.delete(dispose) }
/** Startup waits for this store, so pruning starts later, in writes too small to notice. */
const PRUNE_START_MS = 60_000
const PRUNE_BATCH = 500
const PRUNE_BATCH_PAUSE_MS = 250
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000

function schedulePruning(delayMs: number): void {
  pruning = setTimeout(() => {
    let more = false
    try {
      more = current?.store.prunePayloads(undefined, PRUNE_BATCH) ?? false
    } catch (error) {
      console.warn("[orchestration] could not prune old records; trying again tomorrow", error)
    }
    schedulePruning(more ? PRUNE_BATCH_PAUSE_MS : PRUNE_INTERVAL_MS)
  }, delayMs)
  pruning.unref()
}

export function orchestrationStore(): OrchestrationStore {
  const root = process.env.COGPIT_ORCHESTRATION_ROOT || getDataRoot()
  if (!current || current.root !== root) {
    closeOrchestrationStore()
    current = { root, store: new OrchestrationStore(join(root, "orchestration", "state.sqlite")) }
    schedulePruning(PRUNE_START_MS)
  }
  return current.store
}
export function closeOrchestrationStore(): void { clearTimeout(pruning); pruning = undefined; for (const dispose of disposers) dispose(); disposers.clear(); current?.store.close(); current = undefined }
