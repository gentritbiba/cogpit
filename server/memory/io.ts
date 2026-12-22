import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { createEmbeddingClient, MEMORY_CONFIG_FILE, parseEmbeddingConfig, type FetchLike } from "../../shared/memory/embeddings"
import type { SourceFile } from "../../shared/memory/types"
import { embedPending } from "../../shared/memory/vectors"
import { parseSession } from "../../shared/session/parser"
import { readTranscriptText, TranscriptTooLargeError } from "../agents/transcriptFile"
import type { Embedder, EmbeddingConfigFile } from "./indexer"

/** One embedding run's share of a pass; the next pass carries on. */
const EMBED_BUDGET_MS = 60_000

/**
 * A transcript parsed for the store; null when it is gone. One too large to
 * read whole is filed as empty, so nothing of an earlier version of it stays
 * searchable and it is read again only once it changes.
 */
export async function parseTranscript(file: SourceFile) {
  let text: string
  try {
    text = await readTranscriptText(file.path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    if (!(error instanceof TranscriptTooLargeError)) throw error
    text = ""
  }
  return parseSession(text, { skipStats: true })
}

export async function readEmbeddingConfig(dir: string): Promise<EmbeddingConfigFile> {
  const path = join(dir, MEMORY_CONFIG_FILE)
  try {
    const { mtimeMs, size } = await stat(path)
    return { text: await readFile(path, "utf8"), stamp: `${mtimeMs}:${size}` }
  } catch {
    return { text: null, stamp: "" }
  }
}

/** The embedder `config.json` describes, null when it names no endpoint; throws when it is not usable. */
export function embedderFor(configText: string | null, fetch: FetchLike, env: NodeJS.ProcessEnv = process.env): Embedder | null {
  const { config, error } = parseEmbeddingConfig(configText, env)
  if (error) throw new Error(error)
  if (!config) return null
  const client = createEmbeddingClient(config, fetch)
  return {
    client,
    embedPending: (store, signal) => embedPending(store, client, {
      signal,
      budgetMs: EMBED_BUDGET_MS,
      pause: () => new Promise((resolve) => setImmediate(resolve)),
    }),
  }
}
