// @vitest-environment node
import { EventEmitter } from "node:events"
import { fork, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SourceFile } from "../../../shared/memory/types"
import { startIndexerProcess, type SessionIndex } from "../../memory/indexerProcess"
import { sourceFile } from "./helpers"

const WORKER = resolve("server/memory/indexerWorker.ts")
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cogpit-indexer-process-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const transcript = join(root, "root.jsonl")
  writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "u1", sessionId: "root", timestamp: "2026-11-01T10:00:00.000Z", cwd: "/work", message: { role: "user", content: "fix the flaky websocket reconnect" } })}\n`)
  const files: SourceFile[] = [sourceFile({ path: transcript, sessionId: "root", agentKind: "claude", mtimeMs: 1, size: 1 })]
  const children: ChildProcess[] = []
  const synced = vi.fn()
  const index: SessionIndex = startIndexerProcess({
    dir: join(root, "memory"),
    answers: { listFiles: async () => files, title: async () => "Websocket reconnect" },
    onSynced: synced,
    restartMs: 10,
    startDelayMs: 0,
    spawn: () => {
      const child = fork(WORKER, [], { execPath: "bun", execArgv: [], env: { ...process.env, COGPIT_LIBRARY_HOME: join(root, "library") }, stdio: ["ignore", "ignore", "inherit", "ipc"] })
      children.push(child)
      return child
    },
  })
  cleanups.push(() => index.stop())
  return { index, children, synced }
}

describe("the indexing process", { timeout: 30_000 }, () => {
  it("indexes in a process of its own and lets this one read the store", async () => {
    const { index, synced } = setup()
    expect(index.store()).toBeNull()
    await vi.waitFor(() => expect(synced).toHaveBeenCalled(), { timeout: 20_000 })
    expect(index.store()!.db.prepare("SELECT title FROM sessions").all()).toEqual([expect.objectContaining({ title: "Websocket reconnect" })])
    expect(index.counts()).toEqual({ pendingFiles: 0, pendingEmbeddings: 0 })
    await index.reloadEmbeddings()
    expect(index.embedder()).toBeNull()
  })

  it("starts where a child's channel cannot be unreferenced, as under Bun", async () => {
    const child = Object.assign(new EventEmitter(), { channel: {}, connected: false, unref: vi.fn(), send: vi.fn(), kill: vi.fn() })
    expect(() => startIndexerProcess({
      dir: "/unused",
      answers: { listFiles: async () => [], title: async () => null },
      onSynced: () => {},
      spawn: () => child as unknown as ChildProcess,
    })).not.toThrow()
    expect(child.unref).toHaveBeenCalledOnce()
  })

  it("starts again after a crash, and not after it was stopped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    cleanups.push(() => warn.mockRestore())
    const { index, children, synced } = setup()
    await vi.waitFor(() => expect(synced).toHaveBeenCalled(), { timeout: 20_000 })
    synced.mockClear()
    children[0].kill("SIGKILL")
    await vi.waitFor(() => expect(synced).toHaveBeenCalled(), { timeout: 20_000 })
    expect(children).toHaveLength(2)
    expect(warn).toHaveBeenCalledTimes(1)
    await index.stop()
    expect(children[1].exitCode).toBe(0)
    expect(index.store()).toBeNull()
    expect(children).toHaveLength(2)
  })
})
