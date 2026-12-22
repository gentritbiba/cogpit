import type { SourceFile } from "../../shared/memory/types"
import { allStores } from "../agents"
import { keepLibraryCopies, stopLibrary } from "../library"
import { subscribeTouchedFiles } from "../sessionCatalog/changes"
import { catalogRow } from "../sessionCatalog/rows"
import { startIndexerProcess, type SessionIndex } from "./indexerProcess"
import { memoryDir } from "./paths"

/** Every transcript of every store, sub-agents' files included, as the memory store files them. */
export async function listSourceFiles(): Promise<SourceFile[]> {
  const listings = await Promise.all(allStores().map(async (store) => {
    const files = await store.listTranscripts().catch(() => [])
    return files.map((file): SourceFile => ({
      path: file.filePath,
      mtimeMs: file.mtimeMs,
      size: file.size,
      sessionId: file.sessionId,
      instanceId: store.instanceId ?? "default",
      agentKind: store.kind,
      isSubagent: file.isSubagent,
      parentSessionId: file.parentSessionId,
      agentId: file.agentId,
    }))
  }))
  return listings.flat()
}

/** The title the session list shows when it was set by hand or generated; the store guesses one otherwise. */
async function sessionTitle(file: SourceFile): Promise<string | null> {
  const { meta } = await catalogRow({ filePath: file.path, mtimeMs: file.mtimeMs, size: file.size })
  return meta.customTitle || meta.aiTitle || null
}

let indexer: SessionIndex | null = null
let unsubscribe: (() => void) | null = null

/** Start keeping the memory store current. Called from `startSessionCatalog()`, so never in agent workers. */
export function startMemoryIndexer(): void {
  if (indexer) return
  const running = indexer = startIndexerProcess({
    dir: memoryDir(),
    answers: { listFiles: listSourceFiles, title: sessionTitle },
    onSynced: keepLibraryCopies,
  })
  unsubscribe = subscribeTouchedFiles(() => running.hint())
}

export async function stopMemoryIndexer(): Promise<void> {
  unsubscribe?.()
  unsubscribe = null
  const stopping = indexer
  indexer = null
  await Promise.all([stopping?.stop(), stopLibrary()])
}

/** The running indexer, or null before the catalog starts and in agent workers. */
export function memoryIndexer(): SessionIndex | null {
  return indexer
}
