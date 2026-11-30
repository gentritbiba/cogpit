// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFile, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { createProviderInstance, instanceAuthEnvironment } from "../../agents/instanceConfigurations"
import { createInstanceRuntime, providerInstanceEnvironment } from "../../agents/instanceRuntime"
import { createInstanceStore } from "../../agents/instanceStores"
import { descriptorFor } from "../../../shared/session/agent-descriptors"
import { deriveSessionStatus } from "../../../shared/session/sessionStatus"
import { parseSession } from "../../../shared/session/parser"
import { scopeParsedSession } from "../../../shared/session/instances"
import type { AgentRuntime } from "../../agents/runtimeTypes"
import { subscribe, type StreamBusEvent } from "../../lib/streamBus"
import { registerPluginSkills } from "../../plugins/skillContext"
import { resetServerPortForTest, setServerPort } from "../../lib/portFile"
const originalBrowserHome = process.env.COGPIT_BROWSER_HOME
beforeEach(() => { process.env.COGPIT_BROWSER_HOME = join(process.env.COGPIT_ORCHESTRATION_ROOT!, "browser") })
afterEach(() => { if (originalBrowserHome === undefined) delete process.env.COGPIT_BROWSER_HOME; else process.env.COGPIT_BROWSER_HOME = originalBrowserHome })
const runtimes: AgentRuntime[] = []
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.shutdown() })
async function instance(label: string, args: string[] = []) {
  const configuration = await createProviderInstance({ agent: "acp", label, executable: "bun", args: [resolve("server/__tests__/fixtures/acp-agent.mjs"), ...args] })
  const runtime = createInstanceRuntime(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!)
  runtimes.push(runtime)
  return { configuration, runtime, store: createInstanceStore(configuration) }
}
async function until(predicate: () => boolean, timeout = 10000) { const deadline = Date.now() + timeout; while (!predicate()) { if (Date.now() > deadline) throw new Error("Provider state did not arrive"); await new Promise((resolve) => setTimeout(resolve, 20)) } }
describe("provider instance environment", () => {
  afterEach(() => { resetServerPortForTest(); vi.unstubAllEnvs() })

  it("gives the worker this server's port, never one it inherited", async () => {
    const { configuration } = await instance("Port")
    vi.stubEnv("COGPIT_PORT", "19384")
    expect(providerInstanceEnvironment(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!).COGPIT_PORT).toBeUndefined()
    setServerPort(5200)
    expect(providerInstanceEnvironment(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!).COGPIT_PORT).toBe("5200")
  })

  it("tells the worker where the shared memory store is, since its HOME is its own", async () => {
    const { configuration } = await instance("Memory")
    vi.stubEnv("COGPIT_MEMORY_DIR", "/data/memory")
    expect(providerInstanceEnvironment(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!).COGPIT_MEMORY_DIR).toBe("/data/memory")
  })

  it("keeps an Antigravity account's sign-in in its own home, for its sessions and its sign-in alike", async () => {
    const configuration = await createProviderInstance({ agent: "antigravity", label: "Work Google" })
    expect(providerInstanceEnvironment(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!).SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0")
    expect(instanceAuthEnvironment(configuration)).toMatchObject({ SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", COGPIT_ANTIGRAVITY_HOME: configuration.homeDir })
    const { configuration: other } = await instance("Plain ACP")
    expect(providerInstanceEnvironment(other, process.env.COGPIT_ORCHESTRATION_ROOT!).SSH_CONNECTION).toBeUndefined()
  })
})

describe("provider instances and ACP", () => {

  it("awaits the parent readiness gate before a worker receives its first prompt", async () => {
    const account = await instance("Readiness")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    let release!: () => void
    let entered = false
    let identity: { cwd: string; sessionId?: string } | undefined
    const pending = account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd), message: "first gated prompt", beforeFirstTurn: (value) => { identity = value; entered = true; return new Promise<void>(resolve => { release = resolve }) } })
    await until(() => entered)
    expect(identity?.cwd).toBe(cwd)
    expect(identity?.sessionId).toContain(account.configuration.id)
    const files = await account.store.listSessionFiles()
    expect(files).toHaveLength(1)
    expect(await readFile(files[0]!.filePath, "utf8")).not.toContain("first gated prompt")
    release()
    const started = await pending
    expect(started.cwd).toBe(cwd)
    expect(started.sessionId).toBe(identity?.sessionId)
    expect(await readFile(started.filePath, "utf8")).toContain("first gated prompt")
  }, 20000)

  it("retains the original authority rejection from a worker readiness callback", async () => {
    const account = await instance("Revoked readiness")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const rejected = new Error("Execution grant was revoked")
    await expect(account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd), message: "must never send", beforeFirstTurn: async () => { throw rejected } })).rejects.toBe(rejected)
    const files = await account.store.listSessionFiles()
    expect(await readFile(files[0]!.filePath, "utf8")).not.toContain("must never send")
  }, 20000)

  it("cancels worker startup while the parent readiness gate is pending", async () => {
    const account = await instance("Cancelled readiness")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const controller = new AbortController()
    let entered = false
    const pending = account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd), signal: controller.signal, message: "cancelled first prompt", beforeFirstTurn: () => { entered = true; return new Promise<void>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })) } })
    const rejected = expect(pending).rejects.toThrow("cancelled")
    await until(() => entered)
    controller.abort(new Error("startup cancelled"))
    await rejected
    const files = await account.store.listSessionFiles()
    expect(await readFile(files[0]!.filePath, "utf8")).not.toContain("cancelled first prompt")
  }, 20000)

  it.each(["interrupt", "stop"] as const)("does not submit a prompt when %s arrives during plugin skill loading", async action => {
    const account = await instance("Canceled preparation")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const started = await account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd) })
    let release!: (text: string) => void
    let entered = false
    const unregister = registerPluginSkills(() => { entered = true; return new Promise(resolve => { release = resolve }) })
    try {
      const pending = account.runtime.send(started.sessionId, { message: "must not be dispatched" })
      await until(() => entered && account.runtime.activity(started.sessionId).running)
      expect(account.runtime.activity(started.sessionId).running).toBe(true)
      await account.runtime[action](started.sessionId)
      release("Private skill context")
      expect((await pending).delivery).toBe("busy")
      expect(await readFile(started.filePath, "utf8")).not.toContain("must not be dispatched")
    } finally { release?.(""); unregister() }
    const next = await account.runtime.send(started.sessionId, { message: "after cancellation", filePath: started.filePath })
    expect(next.delivery).toBe("started")
    expect(await next.completion).toMatchObject({ isError: false })
  }, 20000)
  it("qualifies isolated native plans and sends answers only to their owning worker", async () => {
    let executable = resolve("server/__tests__/fixtures/plan-provider.mjs")
    if (process.platform === "win32") {
      const fixture = executable
      executable = join(process.env.COGPIT_ORCHESTRATION_ROOT!, "plan-provider.cmd")
      await writeFile(executable, `@echo off\r\nbun "${fixture}" %*\r\n`)
    }
    const configuration = await createProviderInstance({ agent: "copilot", label: "Plan account", executable })
    const runtime = createInstanceRuntime(configuration, process.env.COGPIT_ORCHESTRATION_ROOT!)
    runtimes.push(runtime)
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const started = await runtime.start({ cwd, dirName: descriptorFor("copilot").dirName.encode(cwd), message: "Make a plan", permissions: { mode: "plan" } })
    await until(() => (runtime.listPendingPlans?.(started.sessionId).length ?? 0) === 1)
    const plan = runtime.listPendingPlans!(started.sessionId)[0]!
    expect(plan.sessionId).toBe(started.sessionId)
    expect(plan.summary).toBe("Synthetic account plan")
    expect(runtime.listPendingPlans?.("foreign-session")).toEqual([])
    await expect(runtime.respondToPlan!("foreign-session", plan.requestId, { approved: true })).rejects.toThrow("different provider instance")
    expect(await runtime.respondToPlan!(started.sessionId, plan.requestId, { approved: true, selectedAction: "autopilot" })).toBe(true)
    await until(() => (runtime.listPendingPlans?.(started.sessionId).length ?? 0) === 0)
    expect(await readFile(started.filePath, "utf8")).toContain('"selectedAction":"autopilot"')
  }, 20000)

  it("reads the model catalog from one native session, whatever the provider can close or reopen", async () => {
    const account = await instance("Catalog")
    const counter = join(account.configuration.homeDir, "user", ".fixture-session-counter")
    for (let read = 0; read < 3; read++) expect((await account.runtime.listModels())?.map((option) => option.value)).toEqual(["", "fixture-default", "fixture-alt"])
    expect(await readFile(counter, "utf8")).toBe("1")
    await account.runtime.shutdown?.()
    const reopened = createInstanceRuntime(account.configuration, process.env.COGPIT_ORCHESTRATION_ROOT!)
    runtimes.push(reopened)
    expect(await reopened.listModels()).toHaveLength(3)
    expect(await readFile(counter, "utf8")).toBe("1")
  }, 20000)

  it("waits for initialization for concurrent creates, forwards scoped live events and honors offered models", async () => {
    const account = await instance("Concurrent")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const request = { cwd, dirName: descriptorFor("acp").dirName.encode(cwd) }
    const [a, b] = await Promise.all([account.runtime.start(request), account.runtime.start(request)])
    expect(a.sessionId).not.toBe(b.sessionId)
    const events: StreamBusEvent[] = []
    const unsubscribe = subscribe(a.sessionId, (event) => events.push(event))
    try {
      const delivered = await account.runtime.send(a.sessionId, { message: "progress", model: "fixture-alt" })
      await delivered.completion
      const completed = parseSession(await readFile(a.filePath, "utf8"))
      expect(deriveSessionStatus(completed.rawMessages).status).toBe("completed")
      expect(account.runtime.activity(a.sessionId).running).toBe(false)
      await until(() => events.some((event) => event.type === "agent_progress"))
      expect(events).toContainEqual({ type: "agent_progress", toolUseId: "native-tool-42", summary: "Fixture progress" })
      // Progress for a call the agent never announced is not a tool card.
      expect(await readFile(a.filePath, "utf8")).not.toContain('"type":"tool_use"')
      expect((await account.runtime.listModels())?.map((option) => option.value)).toContain("fixture-alt")
      await expect(account.runtime.send(a.sessionId, { message: "rejected", model: "unknown-model" })).rejects.toMatchObject({ status: 400 })
      await expect(account.runtime.send(a.sessionId, { message: "rejected", effort: "high" })).rejects.toMatchObject({ status: 400 })
      expect(await readFile(a.filePath, "utf8")).not.toContain("rejected")
    } finally { unsubscribe() }
  }, 20000)
  it("fails incompatible protocols and providers that cannot reload without silently creating a replacement", async () => {
    const invalid = await instance("Invalid protocol", ["--wrong-protocol"])
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const request = { cwd, dirName: descriptorFor("acp").dirName.encode(cwd) }
    await expect(invalid.runtime.start(request)).rejects.toThrow("Unsupported ACP protocol")
    const account = await instance("No reload", ["--no-load"])
    const started = await account.runtime.start(request)
    await account.runtime.shutdown()
    await expect(account.runtime.send(started.sessionId, { message: "reload", filePath: started.filePath })).rejects.toThrow("cannot reload")
  }, 20000)
  it("isolates processes, homes, transcripts and native IDs between two accounts", async () => {
    const [first, second] = await Promise.all([instance("First"), instance("Second")])
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const request = { cwd, dirName: descriptorFor("acp").dirName.encode(cwd) }
    const [a, b] = await Promise.all([first.runtime.start(request), second.runtime.start(request)])
    expect(a.sessionId).not.toBe(b.sessionId)
    const [one, two] = await Promise.all([first.runtime.send(a.sessionId, { message: "one" }), second.runtime.send(b.sessionId, { message: "two" })])
    expect(await one.completion).toMatchObject({ isError: false })
    expect(await two.completion).toMatchObject({ isError: false })
    const parsed = scopeParsedSession(parseSession(await readFile(a.filePath, "utf8")), first.configuration.id)
    expect(parsed.agentKind).toBe("acp")
    expect(parsed.sessionId).toBe(a.sessionId)
    expect(parsed.turns.flatMap((turn) => turn.assistantText).join("\n")).toContain(join(first.configuration.homeDir, "user"))
    expect(await second.store.findSessionFile(a.sessionId)).toBeNull()
    expect(await first.store.findSessionFile(a.sessionId)).toBe(a.filePath)
    await expect(second.runtime.send(a.sessionId, { message: "wrong account" })).rejects.toThrow("different provider instance")
    const env = providerInstanceEnvironment(first.configuration, cwd)
    expect(env.CODEX_HOME).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.HOME).not.toBe(process.env.HOME)
  }, 20000)
  it("keeps native permission option IDs and supports cancel and reload", async () => {
    const account = await instance("Permissions")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const started = await account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd) })
    const sending = await account.runtime.send(started.sessionId, { message: "permission" })
    await until(() => account.runtime.listPendingApprovals(started.sessionId).length === 1)
    const pending = account.runtime.listPendingApprovals(started.sessionId)[0]!
    expect(account.runtime.activity(started.sessionId).running).toBe(true)
    expect(pending.toolUseId).toBe("native-tool-42")
    expect(await account.runtime.respondToApproval(started.sessionId, pending.requestId, "allow")).toBe(true)
    await sending.completion
    expect(account.runtime.activity(started.sessionId).running).toBe(false)
    expect(account.runtime.listPendingApprovals(started.sessionId)).toEqual([])
    expect(await readFile(started.filePath, "utf8")).toContain("native-allow-42")
    // A tool call the agent sends without input is recorded as soon as it is announced.
    await (await account.runtime.send(started.sessionId, { message: "tool" })).completion
    expect(await readFile(started.filePath, "utf8")).toContain('"type":"tool_use","id":"native-tool-7","name":"Fixture tool","input":{}')
    const waiting = await account.runtime.send(started.sessionId, { message: "wait" })
    await until(() => account.runtime.activity(started.sessionId).running)
    expect((await account.runtime.send(started.sessionId, { message: "busy" })).delivery).toBe("busy")
    await account.runtime.interrupt(started.sessionId)
    expect(await waiting.completion).toMatchObject({ isError: true, message: "cancelled" })
    const restarted = await account.runtime.send(started.sessionId, { message: "immediate restart" })
    expect(restarted.delivery).toBe("started")
    expect(await restarted.completion).toMatchObject({ isError: false })
    await account.runtime.shutdown()
    const resumed = await account.runtime.send(started.sessionId, { message: "resumed", filePath: started.filePath })
    expect(await resumed.completion).toMatchObject({ isError: false })
    expect(await readFile(started.filePath, "utf8")).not.toContain("REPLAYED-HISTORY")
  }, 20000)
  it("persists one terminal record after a provider crash and resumes without detached writes", async () => {
    const account = await instance("Crash recovery")
    const cwd = process.env.COGPIT_ORCHESTRATION_ROOT!
    const started = await account.runtime.start({ cwd, dirName: descriptorFor("acp").dirName.encode(cwd) })
    const first = await account.runtime.send(started.sessionId, { message: "success" })
    await first.completion
    const crashed = await account.runtime.send(started.sessionId, { message: "crash" })
    await expect(crashed.completion).rejects.toThrow()
    await until(() => !account.runtime.activity(started.sessionId).running)
    const transcript = await readFile(started.filePath, "utf8")
    expect(deriveSessionStatus(parseSession(transcript).rawMessages).status).toBe("completed")
    expect(transcript.match(/"stop_reason":"end_turn"/g)).toHaveLength(2)
    expect(transcript.match(/"subtype":"error_during_execution"/g)).toHaveLength(1)
    const resumed = await account.runtime.send(started.sessionId, { message: "resumed after crash", filePath: started.filePath })
    expect(await resumed.completion).toMatchObject({ isError: false })
    const restored = await readFile(started.filePath, "utf8")
    expect(restored.match(/"stop_reason":"end_turn"/g)).toHaveLength(3)
    expect(restored.match(/"subtype":"error_during_execution"/g)).toHaveLength(1)
    expect(deriveSessionStatus(parseSession(restored).rawMessages).status).toBe("completed")
  }, 20000)
})
