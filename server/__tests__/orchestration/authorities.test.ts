// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { IncomingMessage } from "node:http"
import { Socket } from "node:net"
import * as streamBus from "../../lib/streamBus"
import { localHost } from "../../sessionHosts/localHost"
import { admitSessionCommand, closeCommandDispatcher, commandDispatcher } from "../../lib/durableSend"
import { __resetEditionForTest, PERSONAL_EDITION } from "../../edition"
import { installFakeEdition } from "../edition/fakeEdition"
import { createInstanceRuntime } from "../../agents/instanceRuntime"
import { instanceSessionId } from "../../../shared/session/instances"
import { descriptorFor } from "../../../shared/session/agent-descriptors"
import type { AgentRuntime } from "../../agents/runtimeTypes"

afterEach(__resetEditionForTest)
describe("durable session authority", () => {
  it("checks receipt access against its native session before and after waiting", async () => {
    const dispatcher = commandDispatcher()
    const conversation = dispatcher.store.ensureConversation({ hostId: "local", agent: "codex", instanceId: "default", sessionId: "private" })
    dispatcher.store.admit("local", "private-receipt", conversation.id, { message: "Private request" })
    let allowed = false
    installFakeEdition({ access: { ...PERSONAL_EDITION.access, levelOf: async (_req, id) => id === "private" && !allowed ? null : "own" } })
    const req = new IncomingMessage(new Socket())
    await expect(localHost.receipt!("private-receipt", req)).rejects.toMatchObject({ status: 403 })
    allowed = true
    const waiting = localHost.receipt!("private-receipt", req, 20)
    const rejected = expect(waiting).rejects.toMatchObject({ status: 403 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    allowed = false
    await rejected
  })
  it("returns inactive read state for another provider account without launching a process", () => {
    const runtime = createInstanceRuntime({ id: "00000000-0000-4000-8000-000000000001", agent: "codex", label: "Account", homeDir: process.env.COGPIT_ORCHESTRATION_ROOT!, createdAt: 1 }, process.env.COGPIT_ORCHESTRATION_ROOT!)
    for (const id of ["native-default", instanceSessionId("00000000-0000-4000-8000-000000000002", "other")]) {
      expect(runtime.activity(id)).toEqual({ live: false, running: false, agentsRunning: false })
      expect(runtime.hasSession(id)).toBe(false)
      expect(runtime.listPendingQuestions(id)).toEqual([])
      expect(runtime.listPendingApprovals(id)).toEqual([])
    }
  })
})

describe("a queued crew chat message", () => {
  it("is held, not delivered, once its sender loses access to the crew lead", async () => {
    let leadAllowed = true
    let running = true
    installFakeEdition({ access: { ...PERSONAL_EDITION.access, levelOf: async (_req, id) => id === "crew-lead" && !leadAllowed ? null : "own" } })
    const send = vi.fn()
    const runtime = { kind: "claude", instanceId: "default", descriptor: descriptorFor("claude"), activity: () => ({ live: true, running }), send } as unknown as AgentRuntime
    const binding = { hostId: "local", agent: "claude" as const, instanceId: "default", sessionId: "crew-member" }
    try {
      await admitSessionCommand({ sessionId: "crew-member", commandId: "crew-mention-0001", request: { message: "@member look at this", notification: true }, runtime, binding, intent: "queue", leadSessionId: "crew-lead" })
      leadAllowed = false
      running = false
      await vi.waitFor(async () => {
        await commandDispatcher().tick()
        expect(commandDispatcher().store.command("local", "crew-mention-0001")?.receipt.state).toBe("held")
      })
      expect(send).not.toHaveBeenCalled()
    } finally { closeCommandDispatcher() }
  })
})

describe("a message the agent never takes", () => {
  it("is reported in its chat once, unless it only notified the session", async () => {
    const events: streamBus.StreamBusEvent[] = []
    const unsubscribe = streamBus.subscribe("refusing-session", (event) => { events.push(event) })
    const send = vi.fn(async () => { throw new Error("The folder /gone does not exist") })
    const runtime = { kind: "claude", instanceId: "default", descriptor: descriptorFor("claude"), activity: () => ({ live: false, running: false }), send } as unknown as AgentRuntime
    const binding = { hostId: "local", agent: "claude" as const, instanceId: "default", sessionId: "refusing-session" }
    const deliver = async (commandId: string, request: { message: string; notification?: boolean }) => {
      await admitSessionCommand({ sessionId: "refusing-session", commandId, request, runtime, binding, intent: "queue" })
      expect((await commandDispatcher().wait("local", commandId, 2000))?.state).toBe("failed")
    }
    try {
      await deliver("refused-notice", { message: "crew update", notification: true })
      await deliver("refused-message", { message: "continue" })
      expect(send).toHaveBeenCalledTimes(2)
      expect(events.filter((event) => event.type === "turn_error")).toEqual([{ type: "turn_error", message: "The folder /gone does not exist" }])
    } finally { unsubscribe(); closeCommandDispatcher() }
  })
})

describe("a retried durable send", () => {
  it("keeps the intent its command was first admitted with when the retry names none", async () => {
    const runtime = { kind: "claude", instanceId: "default", descriptor: descriptorFor("claude"), activity: () => ({ live: true, running: true }) } as unknown as AgentRuntime
    const binding = { hostId: "local", agent: "claude" as const, instanceId: "default", sessionId: "retried-session" }
    const admit = (defaultIntent: "queue" | "steer") => admitSessionCommand({ sessionId: "retried-session", commandId: "retried-send-0001", request: { message: "check the logs" }, runtime, binding, defaultIntent })
    try {
      const first = await admit("queue")
      await expect(admit("steer")).resolves.toMatchObject({ id: first.id, intent: "queue" })
    } finally { closeCommandDispatcher() }
  })
})

describe("a queued send's client", () => {
  it("reaches delivery from the request that queued it, and a retry from another client is the same command", async () => {
    const contexts: Array<{ client?: string }> = []
    installFakeEdition({ turns: { ...PERSONAL_EDITION.turns, send: async (_req, runtime, sessionId, request, context) => { contexts.push(context); return runtime.send(sessionId, request) } } })
    const send = vi.fn(async () => ({ delivery: "started" as const }))
    const runtime = { kind: "claude", instanceId: "default", descriptor: descriptorFor("claude"), activity: () => ({ live: false, running: false }), send } as unknown as AgentRuntime
    const binding = { hostId: "local", agent: "claude" as const, instanceId: "default", sessionId: "cli-session" }
    const request = (url: string, userAgent?: string) => Object.assign(new IncomingMessage(new Socket()), { url, headers: userAgent ? { "user-agent": userAgent } : {} })
    const admit = (req: IncomingMessage) => admitSessionCommand({ sessionId: "cli-session", commandId: "cli-send-0001", request: { message: "run the tests" }, req, runtime, binding, intent: "queue" })
    try {
      const first = await admit(request("/api/session-cli"))
      await expect(admit(request("/api/send-message", "Mozilla/5.0"))).resolves.toMatchObject({ id: first.id })
      expect((await commandDispatcher().wait("local", "cli-send-0001", 2000))?.state).toBe("completed")
      expect(contexts).toEqual([expect.objectContaining({ client: "agent" })])
      expect(send.mock.calls[0]).not.toHaveProperty([1, "telemetryClient"])
    } finally { closeCommandDispatcher() }
  })
})
