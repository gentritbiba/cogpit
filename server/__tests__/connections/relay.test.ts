// @vitest-environment node
import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_KINDS, descriptorFor } from "../../../shared/session/agent-descriptors"
import { instanceSessionId } from "../../../shared/session/instances"
import type { ProviderInstance } from "../../../shared/contracts/orchestration"
import { createInstanceRuntime } from "../../agents/instanceRuntime"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { sessionOf, type RelayedConnections } from "../../connections/launches"
import { connector, useConnections } from "./fixture"
import { temporaryDir } from "./vaultFixture"

/**
 * An agent on another account of its CLI runs in a worker process, which has
 * neither the vault nor the bearers: the server prepares each launch's
 * connections and sends them along, and binds the bearer to the scoped id.
 */

interface Sent { id?: number; method?: string; args?: unknown[] }

const worker = vi.hoisted(() => ({ current: null as null | (EventEmitter & { connected: boolean; sent: Sent[]; send: (message: Sent, done?: (error: Error | null) => void) => boolean; kill: () => void }) }))
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  fork: () => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      sent: [] as Sent[],
      send(message: Sent, done?: (error: Error | null) => void) {
        child.sent.push(message)
        done?.(null)
        return true
      },
      kill: () => {},
    })
    worker.current = child
    return child
  },
}))

const KIND = AGENT_KINDS.find((kind) => descriptorFor(kind).capabilities.connections)!
const NATIVE = "11111111-1111-4111-8111-111111111111"

let dataDir = ""
beforeEach(async () => { dataDir = await temporaryDir() })
useConnections({ dir: () => dataDir, directory: PERSONAL_CONNECTIONS, publicUrl: null })

/** The next message the worker was sent for `method`, and its answer. */
async function nextCall(method: string, answer: (sent: Sent) => void): Promise<Sent> {
  await vi.waitFor(() => expect(worker.current?.sent.some((message) => message.method === method)).toBe(true))
  const sent = worker.current!.sent.find((message) => message.method === method)!
  worker.current!.sent.splice(worker.current!.sent.indexOf(sent), 1)
  answer(sent)
  return sent
}

describe("an agent another account of its CLI runs", () => {
  it("launches with the connections this server prepared, its bearer bound to the scoped session", async () => {
    await connector()
    const instance: ProviderInstance = { id: "work", agent: KIND, label: "Work", homeDir: await temporaryDir(), createdAt: 1 }
    const runtime = createInstanceRuntime(instance, await temporaryDir())
    const scoped = instanceSessionId(instance.id, NATIVE)

    const starting = runtime.start({ dirName: "-work", cwd: "/work", message: "Look it up" })
    const start = await nextCall("start", ({ id }) => {
      worker.current!.emit("message", { type: "identity", id, sessionId: NATIVE })
      worker.current!.emit("message", { id, value: { sessionId: NATIVE, dirName: "-work" } })
    })
    await starting
    const launched = (start.args![0] as { connections: RelayedConnections }).connections
    expect(launched).toMatchObject({ servers: [{ name: "tasks", url: "http://127.0.0.1:1/api/connections/mcp/tasks" }], hostAccounts: true, hostServers: true })
    expect(launched).not.toHaveProperty("bind")
    expect(sessionOf(launched.bearer)).toBe(scoped)

    const sending = runtime.send(scoped, { message: "And then?" })
    const send = await nextCall("send", ({ id }) => worker.current!.emit("message", { id, value: { delivery: "started" } }))
    await sending
    expect(send.args![0]).toBe(NATIVE)
    expect((send.args![1] as { connections: RelayedConnections }).connections).toMatchObject({ bearer: launched.bearer, servers: launched.servers })
  })
})
