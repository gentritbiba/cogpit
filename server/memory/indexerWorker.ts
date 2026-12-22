/**
 * The process that keeps the memory store and the library current. Reading
 * transcripts and writing SQLite block a thread for as long as they take, so
 * they run here, below normal priority, instead of on the server's event loop.
 */
import { constants, setPriority } from "node:os"
import { stopLibrary, syncLibraryFrom } from "../library"
import { createMemoryIndexer, type MemoryIndexer } from "./indexer"
import { embedderFor, parseTranscript, readEmbeddingConfig } from "./io"
import type { IndexerMessage, IndexerRequests, ServerMessage } from "./protocol"
import { openServerMemoryStore } from "./store"

const waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>()
let nextId = 0
let indexer: MemoryIndexer | null = null

function send(message: IndexerMessage): void {
  if (process.connected) process.send?.(message)
}

function ask<M extends keyof IndexerRequests>(method: M, params: IndexerRequests[M]["params"]): Promise<IndexerRequests[M]["result"]> {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    send({ type: "request", id, method, params } as IndexerMessage)
  })
}

function start(dir: string, startDelayMs?: number): void {
  const running = indexer = createMemoryIndexer({
    startDelayMs,
    openStore: () => openServerMemoryStore(dir),
    listFiles: () => ask("listFiles", null),
    parse: parseTranscript,
    title: (file) => ask("title", file),
    readEmbeddingConfig: () => readEmbeddingConfig(dir),
    createEmbedder: (text) => {
      send({ type: "embedding-config", text: null })
      const embedder = embedderFor(text, fetch)
      if (embedder) send({ type: "embedding-config", text })
      return embedder
    },
    afterSync: async (store) => {
      await syncLibraryFrom(store)
      send({ type: "synced" })
    },
    onState: () => send({ type: "state", state: { ...running.counts(), open: running.store() !== null, embeddingError: running.embeddingError() } }),
  })
  running.start()
}

async function stop(): Promise<void> {
  const stopping = indexer
  indexer = null
  for (const { reject } of waiting.values()) reject(new Error("The indexer is stopping"))
  waiting.clear()
  // Started first: the indexer's stop waits for its pass, and the pass for the library's read.
  const library = stopLibrary()
  await stopping?.stop()
  await library
}

process.on("message", (message: ServerMessage) => {
  switch (message.type) {
    case "start": return start(message.dir, message.startDelayMs)
    case "hint": return indexer?.hint()
    case "reload":
      void Promise.resolve(indexer?.reloadEmbeddings()).finally(() => send({ type: "reloaded", id: message.id }))
      return
    case "stop":
      void stop().finally(() => process.exit(0))
      return
    case "answer": {
      const call = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error === undefined) call?.resolve(message.result as never)
      else call?.reject(new Error(message.error))
    }
  }
})
process.on("disconnect", () => process.exit(0))

try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL)
} catch { /* A sandbox may refuse; indexing then competes at normal priority. */ }
