import type { SessionSearchIndexing } from "../../shared/contracts/sessionSearch"
import type { SourceFile } from "../../shared/memory/types"

/** What the indexing process asks the server, which knows the agents' stores and the session list's titles. */
export interface IndexerRequests {
  listFiles: { params: null; result: SourceFile[] }
  title: { params: SourceFile; result: string | null }
}

/** What a search needs to know about the indexer, sent whenever it may have changed. */
export interface IndexerState extends SessionSearchIndexing {
  /** The store is open, so the server can read it. */
  open: boolean
  embeddingError: string | null
}

export type IndexerMessage =
  | { [M in keyof IndexerRequests]: { type: "request"; id: number; method: M; params: IndexerRequests[M]["params"] } }[keyof IndexerRequests]
  | { type: "state"; state: IndexerState }
  /** The configuration embedding runs with from now on; null when it is off. */
  | { type: "embedding-config"; text: string | null }
  | { type: "synced" }
  | { type: "reloaded"; id: number }

export type ServerMessage =
  | { type: "start"; dir: string; startDelayMs?: number }
  | { type: "answer"; id: number; result?: unknown; error?: string }
  | { type: "hint" }
  | { type: "reload"; id: number }
  | { type: "stop" }
