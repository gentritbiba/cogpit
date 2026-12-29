import { mayActHostWide, markDecided } from "../edition"
import { orchestrationStore } from "../orchestration/storage"
import { createProviderInstance } from "../agents/instanceConfigurations"
import { providerSetupCommand } from "../agents/signIn"
import { runtimeFor } from "../agents/runtimes"
import { removeInstanceRuntime } from "../agents/instanceRuntimes"
import { sendAgentError } from "./agentErrors"
import { AGENT_KINDS, descriptorFor, type AgentKind } from "../../shared/session/agent-descriptors"
import { agentAccounts } from "../agents/accounts"
import { sendJson, withJsonBody, type UseFn } from "../http"

export function registerAgentAccountRoutes(use: UseFn) {
  use("/api/provider-instances", async (req, res, next) => {
    if (req.method === "GET") {
      markDecided(req)
      const administer = mayActHostWide(req)
      const instances = orchestrationStore().instances().map((instance) => administer ? { ...instance, setupCommand: providerSetupCommand(instance) } : { id: instance.id, agent: instance.agent, label: instance.label, retired: instance.retired })
      return sendJson(res, 200, { instances, administer })
    }
    if (req.method !== "POST") return next()
    if (!mayActHostWide(req)) return sendJson(res, 403, { error: "Only a host administrator can configure executables and accounts" })
    markDecided(req)
    withJsonBody<Record<string, unknown>>(req, res, async (body) => {
      try {
        if (body.action === "create") return sendJson(res, 201, { instance: await createProviderInstance(body) })
        const instance = orchestrationStore().instances().find((value) => value.id === body.instanceId)
        if (!instance) return sendJson(res, 404, { error: "Provider instance not found" })
        if (body.action === "restore") { orchestrationStore().putInstance({ ...instance, retired: false }); return sendJson(res, 200, { success: true }) }
        const runtime = runtimeFor(instance.agent, instance.id)
        if (body.action === "runtime") return sendJson(res, 200, { runtime: await runtime.describeRuntime(true), models: await runtime.listModels() })
        if (body.action !== "remove") return sendJson(res, 400, { error: "Unknown instance action" })
        if (orchestrationStore().defaultAccount(instance.agent) === instance.id) return sendJson(res, 409, { error: "Choose another default before archiving this account" })
        if (runtime.isBusy?.() || runtime.listActive().length || runtime.listPendingApprovals().length || orchestrationStore().pending().some((command) => orchestrationStore().conversation(command.receipt.conversationId)?.binding.instanceId === instance.id)) return sendJson(res, 409, { error: "Finish or cancel this instance’s work before removing it" })
        orchestrationStore().putInstance({ ...instance, retired: true })
        await removeInstanceRuntime(instance.id)
        sendJson(res, 200, { success: true, retainedHistory: true })
      } catch (error) { sendAgentError(res, error, "Provider setup failed") }
    })
  })
  use("/api/agent-accounts", async (req, res, next) => {
    const segments = new URL(req.url || "/", "http://localhost").pathname.split("/").filter(Boolean)
    const [kind, action, ...rest] = segments
    if (!(AGENT_KINDS as readonly string[]).includes(kind ?? "") || rest.length > 0) return next()
    const agent = kind as AgentKind
    if (!descriptorFor(agent).capabilities.accountSwitching) return sendJson(res, 404, { error: "Accounts are unavailable for this agent" })
    const administer = mayActHostWide(req)
    if (!action && req.method === "GET") {
      const usage = new URL(req.url || "/", "http://localhost").searchParams.has("usage")
      try {
        sendJson(res, 200, await agentAccounts(agent, administer, usage))
      } catch (error) { sendAgentError(res, error, "Unable to load accounts") }
      return
    }
    if (action !== "switch" || req.method !== "POST") return next()
    if (!administer) return sendJson(res, 403, { error: "Only a host administrator can change the default account" })
    withJsonBody<{ instanceId?: unknown }>(req, res, (body) => {
      if (typeof body?.instanceId !== "string" || !body.instanceId) return sendJson(res, 400, { error: "An account ID is required" })
      try {
        orchestrationStore().setDefaultAccount(agent, body.instanceId)
        sendJson(res, 200, { defaultId: body.instanceId })
      } catch (error) { sendAgentError(res, error, "Unable to change the default account") }
    })
  })
}
