import { fork, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { MemoryStore } from "../../shared/memory/store"
import type { Embedder, MemoryIndexer } from "./indexer"
import { embedderFor } from "./io"
import type { IndexerMessage, IndexerRequests, IndexerState, ServerMessage } from "./protocol"
import { openServerMemoryStore } from "./store"

export type SessionIndex = Pick<MemoryIndexer, "hint" | "reloadEmbeddings" | "stop" | "store" | "embedder" | "embeddingError" | "counts">

export interface IndexerProcessOptions {
  dir: string
  answers: { [M in keyof IndexerRequests]: (params: IndexerRequests[M]["params"]) => Promise<IndexerRequests[M]["result"]> }
  /** The library's rows are up to date with the store. */
  onSynced(): void
  spawn?(): ChildProcess
  restartMs?: number
  startDelayMs?: number
}

const RESTART_MS = 30_000
const MAX_RESTART_MS = 30 * 60_000
/** A pass stops at its next file; past this the process is ended, which SQLite recovers from. */
const STOP_GRACE_MS = 5_000
const IDLE: IndexerState = { open: false, pendingFiles: 0, pendingEmbeddings: 0, embeddingError: null }

function spawnIndexer(): ChildProcess {
  const source = fileURLToPath(new URL("./indexerWorker.ts", import.meta.url))
  const script = existsSync(source) ? source : fileURLToPath(new URL("./memory-indexer.js", import.meta.url))
  return fork(script, [], {
    execPath: script.endsWith(".ts") ? "bun" : process.execPath,
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  })
}

/** Runs the indexer in its own process and answers for it here, over this process's own connection to the store. */
export function startIndexerProcess(options: IndexerProcessOptions): SessionIndex {
  let child: ChildProcess | null = null
  let state = IDLE
  let store: MemoryStore | null = null
  let embedder: Embedder | null = null
  let stopping: Promise<void> | null = null
  let restart: ReturnType<typeof setTimeout> | null = null
  let restartMs = options.restartMs ?? RESTART_MS
  let nextId = 0
  const reloads = new Map<number, () => void>()

  function send(message: ServerMessage): void {
    if (child?.connected) child.send(message, () => {})
  }

  async function answer(message: Extract<IndexerMessage, { type: "request" }>): Promise<void> {
    try {
      const result = message.method === "listFiles" ? await options.answers.listFiles(message.params) : await options.answers.title(message.params)
      send({ type: "answer", id: message.id, result })
    } catch (error) {
      send({ type: "answer", id: message.id, error: String(error) })
    }
  }

  function receive(message: IndexerMessage): void {
    switch (message.type) {
      case "request": return void answer(message)
      case "state":
        state = message.state
        return
      case "embedding-config":
        embedder = message.text === null ? null : embedderFor(message.text, fetch)
        return
      case "synced":
        restartMs = options.restartMs ?? RESTART_MS
        return options.onSynced()
      case "reloaded":
        reloads.get(message.id)?.()
        reloads.delete(message.id)
    }
  }

  function gone(process: ChildProcess, reason: string): void {
    if (child !== process) return
    child = null
    for (const settle of reloads.values()) settle()
    reloads.clear()
    if (stopping) return
    console.warn(`[memory] the indexer stopped (${reason}); starting it again in ${Math.round(restartMs / 1000)} s`)
    restart = setTimeout(launch, restartMs)
    restart.unref()
    restartMs = Math.min(MAX_RESTART_MS, restartMs * 2)
  }

  function launch(): void {
    const started = child = (options.spawn ?? spawnIndexer)()
    started.on("message", (message) => { if (child === started) receive(message as IndexerMessage) })
    started.on("error", (error) => gone(started, error.message))
    started.on("exit", (code, signal) => gone(started, signal ?? `exit ${code}`))
    // Neither the process nor its channel keeps a server alive that has nothing else to do.
    // Bun's channel has no unref.
    started.unref()
    started.channel?.unref?.()
    send({ type: "start", dir: options.dir, startDelayMs: options.startDelayMs })
  }

  launch()

  return {
    hint: () => send({ type: "hint" }),
    reloadEmbeddings: () => new Promise((resolve) => {
      if (!child?.connected) return resolve()
      const id = ++nextId
      reloads.set(id, resolve)
      send({ type: "reload", id })
    }),
    store() {
      if (!store && state.open && !stopping) store = openServerMemoryStore(options.dir)
      return store
    },
    embedder: () => embedder,
    embeddingError: () => state.embeddingError,
    counts: () => ({ pendingFiles: state.pendingFiles, pendingEmbeddings: state.pendingEmbeddings }),
    stop() {
      stopping ??= (async () => {
        if (restart) clearTimeout(restart)
        const ending = child
        if (ending?.connected) {
          const exited = new Promise<void>((resolve) => ending.once("exit", () => resolve()))
          const deadline = setTimeout(() => ending.kill("SIGKILL"), STOP_GRACE_MS)
          ending.ref()
          send({ type: "stop" })
          await exited
          clearTimeout(deadline)
        }
        store?.close()
        store = null
      })()
      return stopping
    },
  }
}
