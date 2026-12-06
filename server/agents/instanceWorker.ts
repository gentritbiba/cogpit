import { setConfigPath, setDataRoot, loadConfig } from "../config"
import { refreshDirs } from "../dirs"
import { runtimeFor } from "./runtimes"
import type { AgentKind } from "../../shared/session/agent-descriptors"
import { isRecord } from "../../shared/objects"
import * as streamBus from "../lib/streamBus"
import { installCogpitSkill } from "./skills"
import { registerPluginSkills } from "../plugins/skillContext"
import { relayConnections, type RelayedConnections } from "../connections/launches"

const kind = process.env.COGPIT_WORKER_AGENT as AgentKind
const dataRoot = process.env.COGPIT_WORKER_DATA_ROOT
if (!dataRoot || !kind || !process.send) throw new Error("Instance worker must be started by Cogpit")
setDataRoot(dataRoot)
setConfigPath(process.env.COGPIT_WORKER_CONFIG_PATH ?? "")
await loadConfig()
refreshDirs()
installCogpitSkill([kind])
const runtime = runtimeFor(kind)
const withConnections = relayConnections()
const startups = new Map<number, AbortController>()
const readiness = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
const answers = new Map<string, () => void>()
const methods = new Set(["start", "send", "interrupt", "stop", "stopAll", "deleteSession", "respondToApproval", "respondToAllApprovals", "respondToPlan", "answerQuestion", "describeRuntime", "listModels", "liveUsageRecords", "fork", "shutdown", "snapshot", "commitAnswer"])
function send(message: unknown) { if (process.connected) process.send?.(message) }
let skillRequestId = 0
const skillRequests = new Map<number, { resolve: (value: string) => void; timer: ReturnType<typeof setTimeout> }>()
const unregisterSkills = registerPluginSkills(cwd => new Promise(resolve => {
  if (skillRequests.size >= 64) { resolve(""); return }
  const requestId = ++skillRequestId
  const timer = setTimeout(() => { skillRequests.delete(requestId); resolve("") }, 5000)
  timer.unref()
  skillRequests.set(requestId, { resolve, timer })
  send({ type: "plugin-skills", requestId, cwd })
}))
function snapshot() {
  const ids = runtime.listActive().map((s) => s.sessionId)
  return { active: runtime.listActive(), activity: Object.fromEntries(ids.map((id) => [id, runtime.activity(id)])), approvals: runtime.listPendingApprovals(), questions: runtime.listPendingQuestions(), plans: runtime.listPendingPlans?.() ?? [] }
}
const watched = new Set<string>()
const streamSubscriptions = new Map<string, () => void>()
function watch(id: string) {
  if (watched.has(id)) return
  watched.add(id)
  streamSubscriptions.set(id, streamBus.subscribe(id, (event) => send({ type: "stream", sessionId: id, event })))
}
function unwatch(id: string) { watched.delete(id); streamSubscriptions.get(id)?.(); streamSubscriptions.delete(id); streamBus.clear(id) }
function publishSnapshot() {
  send({ type: "snapshot", value: { ...snapshot(), activity: Object.fromEntries([...watched].map((id) => [id, runtime.activity(id)])) } })
}
const poll = setInterval(publishSnapshot, 300)
poll.unref()
process.on("message", (message: unknown) => {
  if (isRecord(message) && typeof message.id === "number" && message.type === "startup-abort") {
    startups.get(message.id)?.abort(new Error("Session startup cancelled"))
    readiness.get(message.id)?.reject(new Error("Session startup cancelled"))
    readiness.delete(message.id)
    return
  }
  if (isRecord(message) && typeof message.id === "number" && message.type === "startup-ready-result") {
    const pending = readiness.get(message.id)
    readiness.delete(message.id)
    if (typeof message.error === "string") pending?.reject(new Error(message.error))
    else pending?.resolve()
    return
  }
  if (isRecord(message) && message.type === "plugin-skills-result" && typeof message.requestId === "number") {
    const request = skillRequests.get(message.requestId)
    if (request) { clearTimeout(request.timer); skillRequests.delete(message.requestId); request.resolve(typeof message.instructions === "string" && Buffer.byteLength(message.instructions) <= 131072 ? message.instructions : "") }
    return
  }
  if (!isRecord(message) || typeof message.id !== "number" || typeof message.method !== "string" || !methods.has(message.method) || !Array.isArray(message.args)) return
  const { id, method, args } = message
  void (async () => {
    if (method === "snapshot") return snapshot()
    if (method === "commitAnswer") { answers.get(JSON.stringify(args))?.(); answers.delete(JSON.stringify(args)); return true }
    if (method === "liveUsageRecords") { args[0] = new Map((args[0] as Array<[string, Array<[string, unknown]>]>).map(([id, models]) => [id, new Map(models)])); args[1] = Array.isArray(args[1]) ? new Set(args[1]) : undefined }
    if (method === "start" && isRecord(args[0])) {
      args[0].onSessionId = (sessionId: string) => { watch(sessionId); send({ type: "identity", id, sessionId }) }
      const controller = new AbortController()
      startups.set(id, controller)
      args[0].signal = controller.signal
      if (args[0].beforeFirstTurn === true) args[0].beforeFirstTurn = (identity: { sessionId?: string; cwd: string; nativeWorktree?: boolean }) => new Promise<void>((resolve, reject) => {
        readiness.set(id, { resolve, reject })
        send({ type: "startup-ready", id, ...identity })
      })
      else args[0].beforeFirstTurn = undefined
    }
    if (typeof args[0] === "string") watch(args[0])
    const operation = runtime[method as keyof typeof runtime]
    if (typeof operation !== "function") throw new Error("Unsupported runtime operation")
    // A start or send carries the connections the server prepared for it, which the agent launches with.
    const request = method === "start" ? args[0] : method === "send" ? args[1] : undefined
    const connections = isRecord(request) && isRecord(request.connections) ? request.connections as unknown as RelayedConnections : null
    if (isRecord(request)) delete request.connections
    const result: unknown = await withConnections(connections, () => Reflect.apply(operation, runtime, args))
    if (method === "deleteSession" || method === "stop") unwatch(String(args[0]))
    if (method === "stopAll" || method === "shutdown") for (const id of watched) unwatch(id)
    if (method === "answerQuestion" && isRecord(result)) {
      if (typeof result.onDelivered === "function") answers.set(JSON.stringify([args[0], args[1]]), result.onDelivered as () => void)
      return { ...result, onDelivered: undefined }
    }
    if (method === "send" && isRecord(result)) {
      let completion = result.completion as Promise<unknown> | undefined
      if (!completion && typeof result.turnId === "string" && runtime.waitForCompletion) completion = runtime.waitForCompletion(String(args[0]), result.turnId)
      if (completion) {
        void completion.then((value) => {
          publishSnapshot()
          send({ type: "completion", id, value })
        }, (error: unknown) => {
          publishSnapshot()
          send({ type: "completion", id, error: error instanceof Error ? error.message : "Turn completion unavailable" })
        })
      }
      return { ...result, completion: undefined, hasCompletion: Boolean(completion) }
    }
    return result
  })().finally(() => { startups.delete(id); readiness.delete(id) }).then((value) => send({ id, value }), (error: unknown) => send({ id, error: error instanceof Error ? error.message : "Instance operation failed", status: isRecord(error) ? error.status : undefined, code: isRecord(error) ? error.code : undefined }))
})
async function close() { clearInterval(poll); unregisterSkills(); for (const request of skillRequests.values()) { clearTimeout(request.timer); request.resolve("") }; skillRequests.clear(); await runtime.shutdown(); process.disconnect?.() }
process.on("disconnect", () => { void close().finally(() => process.exit(0)) })
