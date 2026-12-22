// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrchestrationStore } from "../../orchestration/store"
import { CommandDispatcher, type DispatchDelivery } from "../../orchestration/dispatcher"
import { formatMessageBatch } from "../../../shared/session/messageBatch"

const stores: OrchestrationStore[] = []
const roots: string[] = []
function open(path = ":memory:", now?: () => number) { const store = new OrchestrationStore(path, now); stores.push(store); return store }
const binding = { hostId: "local", agent: "codex" as const, instanceId: "default", sessionId: "native-1" }
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe("durable orchestration", () => {
  it("reads only queued commands in FIFO order on an idle dispatcher tick", () => {
    const store = open()
    const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    const heldConversation = store.ensureConversation({ ...binding, sessionId: "native-held" })
    store.admit("owner", "held-command", heldConversation.id, { message: "held" })
    for (const id of ["z-first-queued", "a-second-queued"]) store.admit("owner", id, conversation.id, { message: id })
    const held = store.claim("owner", "held-command", lease)!
    store.finish(held, lease, "held")
    const read = vi.spyOn(store, "command")
    expect(store.queued().map((command) => command.receipt.id)).toEqual(["z-first-queued", "a-second-queued"])
    expect(read.mock.calls.map(([, id]) => id)).toEqual(["z-first-queued", "a-second-queued"])
    expect(store.pending().map((command) => command.receipt.state).sort()).toEqual(["held", "queued", "queued"])
  })

  it("keeps provider instances between reads until this or another connection changes them", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-instances-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const store = open(path)
    const instance = { id: "account-1", agent: "codex" as const, label: "Work", homeDir: "/home/work", createdAt: 1 }
    store.putInstance(instance)
    const first = store.instances()
    expect(first).toEqual([instance])
    expect(store.instances()).toBe(first)
    store.putInstance({ ...instance, label: "Renamed" })
    expect(store.instances()[0]?.label).toBe("Renamed")
    const other = new DatabaseSync(path)
    try { other.prepare("DELETE FROM instances WHERE id=?").run("account-1") } finally { other.close() }
    expect(store.instances()).toEqual([])
    store.putInstance(instance)
    store.deleteInstance("account-1")
    expect(store.instances()).toEqual([])
  })

  it("lists the conversations a queued message starts next, as startsNext tells each one", () => {
    const store = open()
    const lease = store.acquire("host")!
    const conversation = (sessionId: string) => store.ensureConversation({ ...binding, sessionId })
    const queued = conversation("native-queued")
    const behindHeld = conversation("native-behind-held")
    const notice = conversation("native-notice")
    const idle = conversation("native-idle")
    store.admit("owner", "queued-turn", queued.id, { message: "next" })
    store.admit("owner", "held-turn", behindHeld.id, { message: "held" })
    store.finish(store.claim("owner", "held-turn", lease)!, lease, "held")
    store.admit("owner", "after-held", behindHeld.id, { message: "waits" })
    store.admit("owner", "notice-only", notice.id, { message: "New crew message", onlyWhileRunning: true }, "steer")
    const starting = store.conversationsStartingNext()
    expect([...starting]).toEqual([queued.id])
    for (const { id } of [queued, behindHeld, notice, idle]) expect(starting.has(id)).toBe(store.startsNext(id))
  })

  it("cancels what still waits for a stopped session, from every account, and mutes its children's results", () => {
    const store = open()
    const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    const other = store.ensureConversation({ ...binding, sessionId: "native-other" })
    store.admit("owner", "in-flight-turn", conversation.id, { message: "running" })
    store.claim("owner", "in-flight-turn", lease)
    store.admit("owner", "waiting-message", conversation.id, { message: "later" })
    store.admit("teammate", "waiting-message-too", conversation.id, { message: "also later" })
    store.admit("owner", "parked-message", conversation.id, { message: "held" })
    store.finish(store.claim("owner", "parked-message", lease) ?? store.command("owner", "parked-message")!, lease, "held")
    store.admit("owner", "elsewhere-message", other.id, { message: "another session" })
    expect(store.cancelWaiting(conversation.id)).toBe(3)
    expect(["waiting-message", "parked-message"].map((id) => store.command("owner", id)!.receipt)).toEqual([
      expect.objectContaining({ state: "cancelled", error: "The session was stopped" }),
      expect.objectContaining({ state: "cancelled" }),
    ])
    expect(store.command("teammate", "waiting-message-too")!.receipt.state).toBe("cancelled")
    expect(store.command("owner", "in-flight-turn")!.receipt.state).toBe("dispatching")
    expect(store.command("owner", "elsewhere-message")!.receipt.state).toBe("queued")

    const running = store.putTask("owner", { sourceId: "stopped-parent-1", parentSessionId: "stopped", childSessionId: "helper" })
    const done = store.putTask("teammate", { sourceId: "stopped-parent-2", parentSessionId: "stopped", childSessionId: "helper-2" })
    store.updateTask("teammate", done.id, { state: "completed" })
    const unrelated = store.putTask("owner", { sourceId: "other-parent", parentSessionId: "lead", childSessionId: "stopped" })
    expect(store.muteTasksOf("stopped")).toBe(2)
    expect(store.tasks("owner", "stopped").find((task) => task.id === running.id)).toMatchObject({ state: "running", acknowledgedAt: expect.any(Number) })
    expect(store.tasks("teammate", "stopped")[0]?.acknowledgedAt).toEqual(expect.any(Number))
    expect(store.tasks("owner", "lead").find((task) => task.id === unrelated.id)?.acknowledgedAt).toBeUndefined()
  })

  it("indexes queue polling in existing databases without changing saved commands", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-command-index-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const original = new OrchestrationStore(path)
    const conversation = original.ensureConversation(binding)
    original.admit("owner", "saved-command", conversation.id, { message: "keep me" })
    original.putTask("owner", { sourceId: "saved-task", parentSessionId: "parent", childSessionId: "child" })
    original.close()
    const legacy = new DatabaseSync(path)
    legacy.exec("DROP INDEX command_pending; DROP INDEX task_by_parent; DROP INDEX task_by_child; DROP INDEX task_unread_by_parent; CREATE INDEX task_unread ON tasks(scope,json_extract(data,'$.parentSessionId')) WHERE json_extract(data,'$.acknowledgedAt') IS NULL AND json_extract(data,'$.state')<>'cancelled'; CREATE INDEX task_parent ON tasks(scope,json_extract(data,'$.parentSessionId'))")
    legacy.close()
    const reopened = open(path)
    expect(reopened.queued()[0]?.payload).toEqual({ message: "keep me" })
    const db = new DatabaseSync(path)
    try {
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT scope,id FROM commands WHERE state='queued' ORDER BY position").all()
      expect(plan.map((row) => row.detail).join(" ")).toContain("COVERING INDEX command_pending")
      const tasksPlan = db.prepare("EXPLAIN QUERY PLAN SELECT data FROM tasks WHERE scope=? AND json_extract(data,'$.parentSessionId')=?").all("owner", "parent")
      expect(tasksPlan.map((row) => row.detail).join(" ")).toContain("INDEX task_by_parent")
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'task_%' ORDER BY name").all().map((row) => row.name)).toEqual(["task_by_child", "task_by_parent", "task_unpruned", "task_unread_by_parent"])
      const statesPlan = db.prepare("EXPLAIN QUERY PLAN SELECT id,json_extract(data,'$.parentSessionId'),json_extract(data,'$.childSessionId'),json_extract(data,'$.state'),json_extract(data,'$.acknowledgedAt'),json_extract(data,'$.createdAt'),json_extract(data,'$.updatedAt') FROM tasks WHERE scope=? AND json_extract(data,'$.parentSessionId')=?").all("owner", "parent")
      expect(statesPlan.map((row) => row.detail).join(" ")).toContain("COVERING INDEX task_by_parent")
      const unreadPlan = db.prepare("EXPLAIN QUERY PLAN SELECT data FROM tasks WHERE scope=? AND json_extract(data,'$.parentSessionId')=? AND json_extract(data,'$.acknowledgedAt') IS NULL AND json_extract(data,'$.state')<>'cancelled'").all("owner", "parent")
      expect(unreadPlan.map((row) => row.detail).join(" ")).toContain("INDEX task_unread_by_parent")
      expect(reopened.tasks("owner", "parent")[0]?.childSessionId).toBe("child")
    } finally { db.close() }
  })

  it("filters task history by parent and owner before loading results", () => {
    const store = open()
    const first = store.putTask("alice", { sourceId: "first-task", parentSessionId: "parent", childSessionId: "first" })
    store.putTask("alice", { sourceId: "other-parent", parentSessionId: "other", childSessionId: "second" })
    store.putTask("bob", { sourceId: "other-owner", parentSessionId: "parent", childSessionId: "third" })
    expect(store.tasks("alice", "parent").map((task) => task.id)).toEqual([first.id])
    expect(store.tasks("alice", "missing")).toEqual([])
    expect(store.tasks("alice")).toHaveLength(2)
    store.updateTask("alice", first.id, { result: { reply: "finished" } })
    expect(store.tasks("alice", "parent")[0]?.result).toEqual({ reply: "finished" })
    expect(() => store.updateTask("bob", first.id, { state: "completed" })).toThrow("Delegated task not found")
  })

  it("reads where tasks stand without their results", () => {
    const store = open()
    const done = store.putTask("alice", { sourceId: "lean-done", parentSessionId: "parent", childSessionId: "a" })
    store.updateTask("alice", done.id, { state: "completed", result: { reply: "x".repeat(1000) }, notified: ["q-1"] })
    const read = store.putTask("alice", { sourceId: "lean-read", parentSessionId: "parent", childSessionId: "a" })
    store.updateTask("alice", read.id, { state: "completed", acknowledgedAt: 42, notified: ["q-2"] })
    const cancelled = store.putTask("alice", { sourceId: "lean-cancelled", parentSessionId: "parent", childSessionId: "b" })
    store.updateTask("alice", cancelled.id, { state: "cancelled" })
    const running = store.putTask("alice", { sourceId: "lean-running", parentSessionId: "other", childSessionId: "b", commandId: "follow-up" })
    store.putTask("bob", { sourceId: "lean-bob", parentSessionId: "parent", childSessionId: "a" })

    const states = store.taskStates("alice", { parentSessionId: "parent" })
    expect(states.map((task) => task.id).sort()).toEqual([done.id, read.id, cancelled.id].sort())
    expect(states.find((task) => task.id === read.id)).toEqual({ id: read.id, parentSessionId: "parent", childSessionId: "a", state: "completed", createdAt: read.createdAt, updatedAt: expect.any(Number), acknowledgedAt: 42 })
    expect(states.find((task) => task.id === done.id)).not.toHaveProperty("acknowledgedAt")
    expect(store.taskStates("alice", { childSessionIds: ["b"] }).map((task) => task.id).sort()).toEqual([cancelled.id, running.id].sort())
    expect(store.taskStates("alice", { childSessionIds: [] })).toEqual([])

    const unread = store.unreadTasks("alice", "parent")
    expect(unread.map((task) => task.id)).toEqual([done.id])
    expect(unread[0]).not.toHaveProperty("result")
    expect(unread[0]).toMatchObject({ state: "completed", notified: ["q-1"] })
    expect(store.unreadTasks("alice", "other")[0]).toMatchObject({ id: running.id, commandId: "follow-up" })
    expect(store.taskNotices("alice", "parent", "a").sort()).toEqual(["q-1", "q-2"])
    expect(store.task("alice", done.id)?.result).toEqual({ reply: "x".repeat(1000) })
    expect(store.task("bob", done.id)).toBeNull()
  })

  it("cancels a notice when its agent becomes idle during authorization", async () => {
    const store = open()
    const dispatcher = new CommandDispatcher(store)
    dispatcher.start()
    try {
      const conversation = store.ensureConversation(binding)
      store.admit("owner", "notice-idle-race", conversation.id, { message: "New crew message", onlyWhileRunning: true }, "steer")
      let running = true
      let authorizations = 0
      const deliver = vi.fn(async () => ({ delivery: "started" as const }))
      dispatcher.attach("owner", conversation.id, {
        authorize: async () => { if (++authorizations === 2) running = false; return true },
        activity: () => ({ live: true, running }),
        deliver,
      })
      await dispatcher.tick()
      await vi.waitFor(() => expect(store.command("owner", "notice-idle-race")?.receipt.state).toBe("cancelled"))
      expect(deliver).not.toHaveBeenCalled()
    } finally { dispatcher.close() }
  })

  it("cancels a notice rejected by an idle runtime instead of holding it for a new turn", async () => {
    const store = open()
    const dispatcher = new CommandDispatcher(store)
    dispatcher.start()
    try {
      const conversation = store.ensureConversation(binding)
      store.admit("owner", "notice-runtime-race", conversation.id, { message: "New crew message", onlyWhileRunning: true }, "steer")
      const deliver = vi.fn(async () => ({ delivery: "busy" as const }))
      dispatcher.attach("owner", conversation.id, { authorize: async () => true, activity: () => ({ live: true, running: true }), deliver })
      await dispatcher.tick()
      await vi.waitFor(() => expect(store.command("owner", "notice-runtime-race")?.receipt.state).toBe("cancelled"))
      expect(deliver).toHaveBeenCalledOnce()
    } finally { dispatcher.close() }
  })

  it("renews a held dispatcher lease only once a third of it has run out", () => {
    let time = 1_000
    const fresh = open(":memory:", () => time)
    const lease = fresh.acquire("host", 15_000)!
    time = 5_000
    expect(fresh.acquire("host", 15_000)).toEqual(lease)
    // That tick wrote nothing, so the lease still lapses at 16_000.
    time = 16_001
    expect(fresh.acquire("other-host", 15_000)?.epoch).toBe(lease.epoch + 1)

    time = 1_000
    const aging = open(":memory:", () => time)
    const held = aging.acquire("host", 15_000)!
    time = 7_000
    expect(aging.acquire("host", 15_000)).toEqual(held)
    time = 16_001
    expect(aging.acquire("other-host", 15_000)).toBeNull()
  })

  it("keeps answer ownership scoped when callers reuse a command ID", () => {
    let time = 1000
    const store = open(":memory:", () => time); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    const answerQuestion = { instanceId: "default", sessionId: binding.sessionId, requestId: "scoped-question" }
    const payload = { message: "100", answerQuestion }
    store.putQuestion({ ...answerQuestion, data: { question: "Budget?" } })
    const accepted = store.admitAnswer("alice", "answer-command-001", conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId)
    expect(store.admitAnswer("alice", accepted.id, conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId)).toEqual(accepted)
    expect(() => store.admitAnswer("bob", accepted.id, conversation.id, { ...payload, message: "1000" }, "default", binding.sessionId, answerQuestion.requestId)).toThrow("accepted answer")
    store.admit("bob", accepted.id, conversation.id, payload)
    store.cancel("bob", accepted.id)
    expect(store.questions("default")).toEqual([])
    store.replace("alice", accepted.id, "edited-answer-001", { ...payload, message: "200" })
    expect(store.questions("default")).toEqual([])
    time += 31 * 86400000; store.prunePayloads()
    expect(() => store.admitAnswer("bob", "another-answer-001", conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId)).toThrow("accepted answer")
    store.release(lease)
    store.cancel("alice", "edited-answer-001")
    expect(store.questions("default")).toHaveLength(1)
    expect(store.admitAnswer("bob", "another-answer-001", conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId).state).toBe("queued")
  })

  it("blocks a same-ID turn in another scope until the delivered turn completes", () => {
    const store = open(); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    store.admit("alice", "same-command-001", conversation.id, { message: "First" })
    store.admit("bob", "same-command-001", conversation.id, { message: "Second" })
    const first = store.claim("alice", "same-command-001", lease)!
    store.finish(first, lease, "delivered", { delivery: "started" })
    expect(store.claim("bob", "same-command-001", lease)).toBeNull()
    store.finish(first, lease, "completed")
    expect(store.claim("bob", "same-command-001", lease)).not.toBeNull()
  })

  it("keeps a handoff reservation scoped when callers reuse an operation ID", () => {
    const store = open(); const conversation = store.ensureConversation(binding)
    store.beginTransition("alice", "transition-same-command", "hash-a", {}, conversation.id, 1)
    expect(() => store.beginTransition("bob", "transition-same-command", "hash-b", {}, conversation.id, 1)).toThrow("handoff")
    expect(store.operation("bob", "transition-same-command")).toBeNull()
    expect(store.pendingTransition(conversation.id, "bob")).toBeNull()
    expect(() => store.abandonTransition("bob", "transition-same-command", conversation.id)).toThrow("reservation")
    expect(() => store.completeTransition("bob", "transition-same-command", conversation.id, 1, { ...binding, sessionId: "native-2" }, {})).toThrow("reservation")
    expect(store.conversation(conversation.id)?.revision).toBe(1)
    store.abandonTransition("alice", "transition-same-command", conversation.id)
    expect(store.beginTransition("bob", "transition-other-command", "hash-b", {}, conversation.id, 1).fresh).toBe(true)
  })

  it("migrates unique legacy handoff owners and conservatively retains legacy answer links", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-legacy-scopes-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const original = open(path); const conversation = original.ensureConversation(binding)
    original.beginTransition("alice", "transition-legacy-one", "hash", { input: { agent: "codex" } }, conversation.id, 1)
    original.putQuestion({ instanceId: "default", sessionId: binding.sessionId, requestId: "legacy-question", data: { question: "Budget?" }, answerCommandId: "legacy-answer-001" })
    original.close(); stores.splice(stores.indexOf(original), 1)
    const old = new DatabaseSync(path)
    old.exec("ALTER TABLE questions DROP COLUMN answer_scope; ALTER TABLE transitions DROP COLUMN scope; PRAGMA user_version=2")
    old.close()
    const migrated = open(path)
    expect(migrated.pendingTransition(conversation.id, "alice")).toMatchObject({ id: "legacy-one" })
    expect(migrated.pendingTransition(conversation.id, "bob")).toBeNull()
    migrated.abandonTransition("alice", "transition-legacy-one", conversation.id)
    expect(migrated.questions("default")).toEqual([])
    expect(() => migrated.admitAnswer("alice", "legacy-answer-001", conversation.id, { message: "100" }, "default", binding.sessionId, "legacy-question")).toThrow("accepted answer")
  })

  it("reopens a question whose answer an older version left mid-delivery, unless two accounts could own it", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-legacy-answers-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const original = open(path); const conversation = original.ensureConversation(binding)
    const answer = (requestId: string) => ({ message: "100", answerQuestion: { instanceId: "default", sessionId: binding.sessionId, requestId } })
    for (const [requestId, commandId] of [["only-one", "legacy-answer-001"], ["shared-id", "legacy-answer-002"]] as const) {
      original.putQuestion({ instanceId: "default", sessionId: binding.sessionId, requestId, data: { question: "Budget?" } })
      original.admitAnswer("alice", commandId, conversation.id, answer(requestId), "default", binding.sessionId, requestId)
    }
    original.admit("bob", "legacy-answer-002", conversation.id, { message: "unrelated" })
    original.close(); stores.splice(stores.indexOf(original), 1)
    const old = new DatabaseSync(path)
    old.exec("UPDATE questions SET answer_scope=NULL; UPDATE commands SET state='dispatching',receipt=json_set(receipt,'$.state','dispatching') WHERE scope='alice'")
    old.close()
    const migrated = open(path)
    migrated.acquire("host")
    expect(migrated.questions("default").map((question) => question.requestId)).toEqual(["only-one"])
  })

  it("settles messages an older version left awaiting reconciliation as completed", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-legacy-unknown-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const original = open(path); const conversation = original.ensureConversation(binding)
    original.admit("owner", "legacy-unknown", conversation.id, { message: "sent before the upgrade" })
    original.admit("owner", "queued-after", conversation.id, { message: "next" })
    original.close(); stores.splice(stores.indexOf(original), 1)
    const old = new DatabaseSync(path)
    old.prepare("UPDATE commands SET state='unknown',receipt=json_set(receipt,'$.state','unknown','$.error','Inspect native history') WHERE id=?").run("legacy-unknown")
    old.close()
    const migrated = open(path)
    expect(migrated.command("owner", "legacy-unknown")?.receipt).toMatchObject({ state: "completed" })
    expect(migrated.command("owner", "legacy-unknown")?.receipt.error).toBeUndefined()
    const lease = migrated.acquire("host")!
    migrated.resume("owner", conversation.id)
    expect(migrated.claim("owner", "queued-after", lease)).not.toBeNull()
  })

  it("keeps ambiguous legacy handoff ownership blocked after migration", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-ambiguous-scopes-")); roots.push(root)
    const path = join(root, "state.sqlite")
    const original = open(path); const conversation = original.ensureConversation(binding)
    original.beginTransition("alice", "transition-legacy-same", "hash-a", { input: {} }, conversation.id, 1)
    original.beginOperation("bob", "transition-legacy-same", "hash-b", { input: {} })
    original.close(); stores.splice(stores.indexOf(original), 1)
    const old = new DatabaseSync(path)
    old.exec("ALTER TABLE questions DROP COLUMN answer_scope; ALTER TABLE transitions DROP COLUMN scope; PRAGMA user_version=2")
    old.close()
    const migrated = open(path)
    for (const scope of ["alice", "bob"]) {
      expect(migrated.pendingTransition(conversation.id, scope)).toBeNull()
      expect(() => migrated.beginTransition(scope, "transition-legacy-same", "hash", {}, conversation.id, 1)).toThrow("handoff")
      expect(() => migrated.abandonTransition(scope, "transition-legacy-same", conversation.id)).toThrow("reservation")
    }
  })

  it("fences provider I/O when a lease expires while authorization is awaiting", async () => {
    let time = 1000
    const store = open(":memory:", () => time)
    const dispatcher = new CommandDispatcher(store)
    dispatcher.start()
    const conversation = store.ensureConversation(binding)
    store.admit("owner", "lease-revoked-command", conversation.id, { message: "Go" })
    let release!: (value: boolean) => void
    const authorized = new Promise<boolean>((resolve) => { release = resolve })
    let authorizations = 0
    const deliver = vi.fn(async () => ({ delivery: "started" as const }))
    dispatcher.attach("owner", conversation.id, { authorize: async () => ++authorizations === 1 ? true : authorized, deliver, activity: () => ({ live: false, running: false }) })
    await dispatcher.tick()
    expect(authorizations).toBe(2)
    time += 16000
    expect(store.acquire("replacement")).not.toBeNull()
    release(true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(deliver).not.toHaveBeenCalled()
    expect(store.command("owner", "lease-revoked-command")?.receipt.state).toBe("failed")
    dispatcher.close()
  })
  it("reopens rejected answers and preserves the edited answer link", () => {
    const store = open(); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    const answerQuestion = { instanceId: "default", sessionId: binding.sessionId, requestId: "question-1" }
    store.putQuestion({ ...answerQuestion, data: { question: "Budget?" } })
    store.admitAnswer("owner", "answer-command-1", conversation.id, { message: "100", answerQuestion }, "default", binding.sessionId, "question-1")
    store.replace("owner", "answer-command-1", "answer-command-2", { message: "200", answerQuestion })
    expect(store.questions("default")).toEqual([])
    const claimed = store.claim("owner", "answer-command-2", lease)!
    store.finish(claimed, lease, "failed", { error: "Invalid settings" })
    expect(store.questions("default")).toHaveLength(1)
  })

  it("keeps a delivered answer resolved when its subsequent turn fails", () => {
    const store = open(); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    const answerQuestion = { instanceId: "default", sessionId: binding.sessionId, requestId: "delivered-question" }
    store.putQuestion({ ...answerQuestion, data: { question: "Budget?" } })
    const payload = { message: "100", answerQuestion }
    store.admitAnswer("owner", "delivered-answer", conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId)
    const claimed = store.claim("owner", "delivered-answer", lease)!
    store.finish(claimed, lease, "delivered", { delivery: "started" })
    store.finish(claimed, lease, "failed", { error: "Next tool failed" })
    expect(store.questions("default")).toEqual([])
    expect(() => store.admitAnswer("owner", "duplicate-answer", conversation.id, payload, "default", binding.sessionId, answerQuestion.requestId)).toThrow("accepted answer")
  })

  it("fences handoffs, persists their native identity and keeps recovery idempotent", () => {
    const store = open(); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    store.admit("owner", "before-handoff", conversation.id, { message: "queued" })
    store.beginTransition("owner", "transition-one", "hash", { input: { sessionId: binding.sessionId, agent: "codex" } }, conversation.id, 1)
    expect(store.claim("owner", "before-handoff", lease)).toBeNull()
    expect(() => store.admit("owner", "during-handoff", conversation.id, { message: "go" })).toThrow("handoff")
    store.recordOperationIdentity("owner", "transition-one", "native-2")
    expect(store.pendingTransition(conversation.id, "owner")).toMatchObject({ id: "one", sessionId: "native-2" })
    expect(store.pendingTransition(conversation.id, "other")).toBeNull()
    const completed = store.completeTransition("owner", "transition-one", conversation.id, 1, { ...binding, sessionId: "native-2" }, { mode: "handoff" })
    expect(store.operation("owner", "transition-one")?.result).toEqual(completed)
    expect(store.pendingTransition(conversation.id, "owner")).toBeNull()
    expect(store.command("owner", "before-handoff")?.receipt.state).toBe("held")
    store.forgetSession("native-2")
    expect(store.conversation(conversation.id)?.binding.sessionId).toBe(binding.sessionId)
  })

  it("prunes old content while retaining command fingerprints and never prunes work still on its way", () => {
    let time = 1000
    const store = open(":memory:", () => time); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    store.admit("owner", "completed-one", conversation.id, { message: "private text" })
    store.finish(store.claim("owner", "completed-one", lease)!, lease, "completed")
    store.admit("owner", "held-one", conversation.id, { message: "inspect this" })
    store.finish(store.claim("owner", "held-one", lease)!, lease, "held")
    time += 31 * 86400000; store.prunePayloads()
    expect(store.command("owner", "completed-one")?.payload).toEqual({})
    expect(store.admit("owner", "completed-one", conversation.id, { message: "private text" }).state).toBe("completed")
    expect(() => store.admit("owner", "completed-one", conversation.id, { message: "different" })).toThrow("different content")
    expect(store.command("owner", "held-one")?.payload.message).toBe("inspect this")
    expect(store.events(conversation.id, 0).events).toEqual([])
  })
  it("prunes a large backlog a batch at a time and leaves pruned rows alone afterwards", () => {
    let time = 1000
    const store = open(":memory:", () => time); const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    for (const id of ["completed-one", "completed-two", "completed-three"]) {
      store.admit("owner", id, conversation.id, { message: id })
      store.finish(store.claim("owner", id, lease)!, lease, "completed")
    }
    const unpruned = () => ["completed-one", "completed-two", "completed-three"].filter((id) => store.command("owner", id)?.payload.message)
    time += 31 * 86400000
    expect(store.prunePayloads(undefined, 2)).toBe(true)
    expect(unpruned()).toHaveLength(1)
    expect(store.prunePayloads(undefined, 2)).toBe(false)
    expect(unpruned()).toEqual([])
    const db = (store as unknown as { db: { prepare(sql: string): { get(): Record<string, number> } } }).db
    const changes = () => db.prepare("SELECT total_changes() AS n").get().n
    const before = changes()
    store.prunePayloads()
    expect(changes()).toBe(before)
  })

  it("drops chat deliveries settled more than a week ago and keeps pending ones", () => {
    let time = 1000
    const store = open(":memory:", () => time)
    const post = (id: string) => store.postChat("local", id, { rootId: "lead", author: { kind: "user", name: "You" }, text: "Note", mentions: [] }, [{ sessionId: "idle", kind: "notification" }, { sessionId: "busy", kind: "mention" }])
    post("old-message"); time += 8 * 86400000; post("new-message")
    store.skipChatDeliveries(store.chatDeliveries("lead", "local").filter((delivery) => delivery.sessionId === "idle"))
    store.prunePayloads()
    const db = (store as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db
    expect(db.prepare("SELECT sequence,session_id AS id,state FROM crew_chat_deliveries ORDER BY sequence,id").all()).toEqual([
      { sequence: 1, id: "busy", state: "pending" },
      { sequence: 2, id: "busy", state: "pending" },
      { sequence: 2, id: "idle", state: "skipped" },
    ])
  })

  it("syncs messages to disk but not lease renewals or pruning", () => {
    let time = 1000
    const store = open(":memory:", () => time)
    const db = (store as unknown as { db: { exec(sql: string): void; prepare(sql: string): { get(): Record<string, number> } } }).db
    const modes: number[] = []
    const exec = db.exec.bind(db)
    db.exec = (sql) => { if (sql === "COMMIT") modes.push(db.prepare("PRAGMA synchronous").get().synchronous); exec(sql) }
    const [normal, full] = [1, 2]
    const lease = store.acquire("host")!
    const conversation = store.ensureConversation(binding)
    store.admit("owner", "message-one", conversation.id, { message: "keep me" })
    expect(new Set(modes.splice(0))).toEqual(new Set([full]))
    time += 10_000
    expect(store.acquire("host")).toEqual(lease)
    store.prunePayloads()
    expect(modes.splice(0)).toEqual([normal, normal])
    time += 60_000
    expect(store.acquire("other-host")!.epoch).toBe(lease.epoch + 1)
    expect(modes).toEqual([full])
  })

  it("reads its busiest queries through an index", () => {
    const store = open()
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Array<{ detail: string }> } } }).db
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join(" | ")
    expect(plan("SELECT COALESCE(SUM(length(payload)),0) AS n FROM commands")).toContain("COVERING INDEX command_payload_size")
    expect(plan("SELECT scope,id FROM commands WHERE +scope='x' AND state IN ('queued','held') ORDER BY position")).toContain("command_pending")
  })
  it("retains questions and scoped immutable receipts across reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "cogpit-store-")); roots.push(root)
    const path = join(root, "private", "state.sqlite")
    const store = open(path)
    const conversation = store.ensureConversation(binding)
    store.putQuestion({ instanceId: "default", sessionId: "native-1", requestId: "q", data: { question: "Budget?" } })
    const payload = { message: "Answer", images: [{ data: "abc", mediaType: "image/png" }] }
    const accepted = store.admitAnswer("owner", "command-001", conversation.id, payload, "default", "native-1", "q")
    expect(store.admitAnswer("owner", "command-001", conversation.id, payload, "default", "native-1", "q")).toEqual(accepted)
    expect(() => store.admit("owner", "command-001", conversation.id, { message: "Changed" })).toThrow("different content")
    expect(store.command("someone-else", "command-001")).toBeNull()
    store.close(); stores.splice(stores.indexOf(store), 1)
    const reopened = open(path)
    expect(reopened.command("owner", "command-001")?.payload).toEqual(payload)
    expect(reopened.questions("default")).toEqual([])
    expect(reopened.ensureConversation(binding).id).toBe(conversation.id)
    if (process.platform !== "win32") { expect(statSync(path).mode & 0o777).toBe(0o600); expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700) }
  })

  it("serializes two hosts, fences stale callbacks and holds recovery work", () => {
    let time = 1000
    const root = mkdtempSync(join(tmpdir(), "cogpit-fence-")); roots.push(root)
    const a = open(join(root, "state.sqlite"), () => time)
    const b = open(join(root, "state.sqlite"), () => time)
    const leaseA = a.acquire("a", 100)!
    const conversation = a.ensureConversation(binding)
    a.admit("owner", "command-001", conversation.id, { message: "one" })
    a.admit("owner", "command-002", conversation.id, { message: "two" })
    expect(b.acquire("b", 100)).toBeNull()
    const claim = a.claim("owner", "command-001", leaseA)!
    expect(b.claim("owner", "command-001", leaseA)).toBeNull()
    expect(a.claim("owner", "command-002", leaseA)).toBeNull()
    time += 101
    const leaseB = b.acquire("b", 100)!
    expect(leaseB.epoch).toBeGreaterThan(leaseA.epoch)
    expect(a.finish(claim, leaseA, "completed")).toBe(false)
    expect(b.command("owner", "command-001")?.receipt).toMatchObject({ state: "failed", error: expect.stringContaining("send it again") })
    expect(b.command("owner", "command-002")?.receipt.state).toBe("held")
    b.resume("owner", conversation.id)
    expect(b.claim("owner", "command-002", leaseB)).not.toBeNull()
  })

  it("keeps its own lease, epoch and in-flight work after sleeping past the expiry", () => {
    let time = 1000
    const store = open(":memory:", () => time)
    const lease = store.acquire("host", 100)!
    const conversation = store.ensureConversation(binding)
    store.admit("owner", "slept-delivery", conversation.id, { message: "one" })
    store.admit("owner", "slept-queued", conversation.id, { message: "two" })
    const claimed = store.claim("owner", "slept-delivery", lease)!
    store.finish(claimed, lease, "delivered", { delivery: "started" })
    time += 60_000
    expect(store.acquire("host", 100)).toEqual(lease)
    expect(store.command("owner", "slept-queued")?.receipt.state).toBe("queued")
    expect(store.finish(claimed, lease, "completed")).toBe(true)
  })

  it("completes every delivery the agent accepted when another host recovers", () => {
    let time = 1000
    const root = mkdtempSync(join(tmpdir(), "cogpit-recovery-")); roots.push(root)
    const a = open(join(root, "state.sqlite"), () => time)
    const b = open(join(root, "state.sqlite"), () => time)
    const lease = a.acquire("a", 100)!
    const deliver = (id: string, payload: Record<string, unknown>, intent: "queue" | "steer", delivery: "started" | "enqueued") => {
      const conversation = a.ensureConversation({ ...binding, sessionId: id })
      a.admit("owner", id, conversation.id, payload, intent)
      a.finish(a.claim("owner", id, lease)!, lease, "delivered", { delivery })
    }
    deliver("joined-steer", { message: "also check logs" }, "steer", "enqueued")
    deliver("idle-notice", { message: "crew message", notification: true }, "steer", "started")
    deliver("own-turn", { message: "build it" }, "queue", "started")
    time += 101
    b.acquire("b", 100)
    expect(["joined-steer", "idle-notice", "own-turn"].map((id) => b.command("owner", id)?.receipt.state)).toEqual(["completed", "completed", "completed"])
  })

  it("fails a message whose send throws or whose turn is lost, and reports only the one the agent never took", async () => {
    const store = open(); const dispatcher = new CommandDispatcher(store); dispatcher.start()
    const undelivered = vi.fn()
    try {
      const outcomes = {
        "never-sent": async () => { throw new Error("Agent process exited") },
        "turn-lost": async () => ({ delivery: "started" as const, completion: Promise.reject(new Error("stream closed")) }),
      }
      for (const [id, deliver] of Object.entries(outcomes)) {
        const conversation = store.ensureConversation({ ...binding, sessionId: id })
        dispatcher.attach("owner", conversation.id, { authorize: async () => true, activity: () => ({ live: true, running: false }), deliver, undelivered })
        store.admit("owner", id, conversation.id, { message: id })
      }
      await dispatcher.tick()
      expect(await dispatcher.wait("owner", "never-sent", 1000)).toMatchObject({ state: "failed", error: "Agent process exited" })
      expect(await dispatcher.wait("owner", "turn-lost", 1000)).toMatchObject({ state: "failed", error: "stream closed", delivery: "started" })
      expect(undelivered.mock.calls.map(([command, reason]) => [command.receipt.id, reason])).toEqual([["never-sent", "Agent process exited"]])
    } finally { dispatcher.close() }
  })

  it("starts the next queued message after one that failed, without waiting for anyone", async () => {
    const store = open(); const dispatcher = new CommandDispatcher(store); dispatcher.start()
    const outcomes: Record<string, () => Promise<DispatchDelivery>> = {
      "never-sent": async () => { throw new Error("Agent process exited") },
      "stopped-turn": async () => ({ delivery: "started", completion: Promise.resolve({ isError: true, message: "Turn interrupted" }) }),
      "lost-turn": async () => ({ delivery: "started", completion: Promise.reject(new Error("stream closed")) }),
      "last": async () => ({ delivery: "started", completion: Promise.resolve({ isError: false }) }),
    }
    try {
      const conversation = store.ensureConversation(binding)
      dispatcher.attach("owner", conversation.id, { authorize: async () => true, activity: () => ({ live: true, running: false }), deliver: (command) => outcomes[command.receipt.message!]!() })
      for (const id of Object.keys(outcomes)) store.admit("owner", `${id}-command`, conversation.id, { message: id, model: id })
      await dispatcher.tick()
      expect((await dispatcher.wait("owner", "last-command", 3000))?.state).toBe("completed")
      expect(store.commands(conversation.id, "owner").map((command) => command.state)).toEqual(["failed", "failed", "failed", "completed"])
      expect(store.openCommands(conversation.id, "owner")).toEqual([])
    } finally { dispatcher.close() }
  })

  describe("messages waiting together", () => {
    async function drain(admit: (store: OrchestrationStore, conversationId: string) => void, outcome: () => Promise<DispatchDelivery> = async () => ({ delivery: "started", completion: Promise.resolve({ isError: false }) })) {
      const store = open(); const dispatcher = new CommandDispatcher(store); dispatcher.start()
      const conversation = store.ensureConversation(binding)
      const prompts: unknown[] = []
      dispatcher.attach("owner", conversation.id, { authorize: async () => true, activity: () => ({ live: true, running: false }), deliver: async (command) => { prompts.push(command.payload.message); return outcome() } })
      admit(store, conversation.id)
      await dispatcher.tick()
      await vi.waitFor(() => expect(store.pending()).toEqual([]))
      dispatcher.close()
      return { store, conversation, prompts }
    }

    it("go out as one prompt and settle with its turn", async () => {
      const { store, prompts } = await drain((store, id) => {
        for (const n of [1, 2, 3]) store.admit("owner", `waiting-${n}`, id, { message: `report ${n}`, effort: "high" })
      }, async () => ({ delivery: "started", turnId: "turn-1", completion: Promise.resolve({ isError: true, message: "Overloaded" }) }))
      expect(prompts).toEqual([formatMessageBatch(["report 1", "report 2", "report 3"])])
      for (const n of [1, 2, 3]) expect(store.command("owner", `waiting-${n}`)?.receipt).toMatchObject({ state: "failed", error: "Overloaded", turnId: "turn-1", message: `report ${n}` })
    })

    it.each<[string, Record<string, unknown>]>([
      ["a slash command", { message: "/compact" }],
      ["an answer", { message: "yes", questionId: "q1" }],
      ["a scheduled run", { message: "nightly", trigger: { occurrenceId: "o1" } }],
      ["another model", { message: "think", model: "other" }],
    ])("keep their order around %s, which goes alone", async (_name, payload) => {
      const { prompts } = await drain((store, id) => {
        store.admit("owner", "waiting-1", id, { message: "one", model: "usual" })
        store.admit("owner", "waiting-2", id, { message: "two" })
        store.admit("owner", "waiting-3", id, payload)
        store.admit("owner", "waiting-4", id, { message: "four", model: "usual" })
      })
      expect(prompts).toEqual([formatMessageBatch(["one", "two"]), payload.message, "four"])
    })

    it("start a new prompt at one with images", async () => {
      const { prompts } = await drain((store, id) => {
        store.admit("owner", "waiting-1", id, { message: "one" })
        store.admit("owner", "waiting-2", id, { message: "look", images: [{ data: "AA==", mediaType: "image/png" }] })
        store.admit("owner", "waiting-3", id, { message: "three", images: [] })
      })
      expect(prompts).toEqual(["one", formatMessageBatch(["look", "three"])])
    })

    it("stay within what one prompt should hold", async () => {
      const long = "x".repeat(150_000)
      const { prompts } = await drain((store, id) => { for (const n of [1, 2]) store.admit("owner", `waiting-${n}`, id, { message: long }) })
      expect(prompts).toEqual([long, long])
    })

    it("restart the turn once when all are sent now", async () => {
      const { store, conversation, prompts } = await drain((store, id) => {
        for (const n of [1, 2]) store.admit("owner", `waiting-${n}`, id, { message: `report ${n}` })
        store.promoteAll("owner", id, "restart")
      })
      expect(prompts).toEqual([formatMessageBatch(["report 1", "report 2"])])
      expect(store.commands(conversation.id, "owner").map(({ state, intent }) => [state, intent])).toEqual([["cancelled", "queue"], ["cancelled", "queue"], ["completed", "restart"], ["completed", "restart"]])
    })
  })

  it("does not fail a message for the failure of the turn it joined", async () => {
    const store = open(); const dispatcher = new CommandDispatcher(store); dispatcher.start()
    try {
      const failedTurn = { isError: true, message: "The agent stopped before completing this turn." }
      for (const [id, intent, delivery] of [["joined-turn", "steer", "enqueued"], ["own-turn", "queue", "started"]] as const) {
        const conversation = store.ensureConversation({ ...binding, sessionId: id })
        dispatcher.attach("owner", conversation.id, { authorize: async () => true, activity: () => ({ live: true, running: false }), deliver: async () => ({ delivery, completion: Promise.resolve(failedTurn) }) })
        store.admit("owner", id, conversation.id, { message: id }, intent)
      }
      await dispatcher.tick()
      expect((await dispatcher.wait("owner", "joined-turn", 1000))?.state).toBe("completed")
      expect((await dispatcher.wait("owner", "own-turn", 1000))?.state).toBe("failed")
    } finally { dispatcher.close() }
  })

  it("replaces immutable messages, reorders with conflict checks and isolates accounts", () => {
    const store = open(); store.acquire("host")
    const conversation = store.ensureConversation(binding)
    const other = store.ensureConversation({ ...binding, instanceId: "another-account" })
    expect(other.id).not.toBe(conversation.id)
    store.admit("owner", "command-001", conversation.id, { message: "one" })
    store.admit("owner", "command-002", conversation.id, { message: "two" })
    const replaced = store.replace("owner", "command-001", "command-003", { message: "edited" })
    expect(replaced.replaces).toBe("command-001")
    expect(store.command("owner", "command-001")?.receipt.state).toBe("cancelled")
    expect(() => store.reorder("owner", conversation.id, ["command-002"])).toThrow("Queue changed")
    store.reorder("owner", conversation.id, ["command-002", "command-003"])
    expect(store.commands(conversation.id, "owner").filter((c) => c.state === "queued").map((c) => c.id)).toEqual(["command-002", "command-003"])
    store.transition(conversation.id, 1, { ...binding, sessionId: "native-2" })
    expect(store.findConversation(binding)?.binding.sessionId).toBe("native-2")
    expect(store.commands(conversation.id, "owner").filter((c) => c.state === "held")).toHaveLength(2)
    store.resume("owner", conversation.id)
    expect(store.commands(conversation.id, "owner").filter((c) => c.state === "held")).toHaveLength(2)
  })

  it("keeps replay cursors scoped and signals future cursor reset", () => {
    const store = open(); store.acquire("host")
    const conversation = store.ensureConversation(binding)
    store.ensureConversation({ ...binding, sessionId: "secret" })
    store.admit("owner", "command-001", conversation.id, { message: "one" })
    const first = store.events(conversation.id, 0, 1)
    expect(first.hasMore).toBe(true)
    expect(store.events(conversation.id, first.cursor).events.every((e) => e.conversationId === conversation.id)).toBe(true)
    expect(store.events(conversation.id, 99999).reset).toBe(true)
  })

  it("retains a task result after a wait timeout and makes acknowledgements idempotent", () => {
    const store = open()
    const task = store.putTask("owner", { sourceId: "delegation-001", parentSessionId: "parent", childSessionId: "child" })
    expect(store.putTask("owner", { sourceId: "delegation-001", parentSessionId: "parent", childSessionId: "child" }).id).toBe(task.id)
    store.updateTask("owner", task.id, { state: "completed", result: { reply: "Done" } })
    store.updateTask("owner", task.id, { acknowledgedAt: 100 })
    expect(store.tasks("owner", "parent")[0]).toMatchObject({ state: "completed", result: { reply: "Done" }, acknowledgedAt: 100 })
    expect(store.tasks("other")).toEqual([])
  })

  it("dispatches once under retries and refuses revoked access before provider I/O", async () => {
    const store = open(); const dispatcher = new CommandDispatcher(store); dispatcher.start()
    const conversation = store.ensureConversation(binding)
    let authorized = true; let deliveries = 0
    dispatcher.attach("owner", conversation.id, { authorize: async () => authorized, deliver: async () => { deliveries++; return { delivery: "started", completion: Promise.resolve({ isError: false }) } }, activity: () => ({ live: false, running: false }) })
    store.admit("owner", "command-001", conversation.id, { message: "one" })
    store.admit("owner", "command-001", conversation.id, { message: "one" })
    await dispatcher.tick()
    await dispatcher.wait("owner", "command-001", 1000)
    expect(deliveries).toBe(1)
    authorized = false
    store.admit("owner", "command-002", conversation.id, { message: "two" })
    await dispatcher.tick()
    expect(store.command("owner", "command-002")?.receipt.state).toBe("held")
    expect(deliveries).toBe(1)
    dispatcher.close()
  })
})
