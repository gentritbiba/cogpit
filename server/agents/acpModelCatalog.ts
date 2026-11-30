import * as acp from "@agentclientprotocol/sdk"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { AgentKind, ModelOption } from "../../shared/session/agent-descriptors"
import { MODEL_FETCH_TIMEOUT_MS } from "./modelCatalog"
import { withTimeout } from "./timeout"

/**
 * An ACP agent's models, read through a session of Cogpit's own. Agents keep
 * every session they create, so one is reused: reopened where the agent can,
 * and kept open for the connection where it cannot close one.
 */

/** Beside the transcripts: the id of the session the catalog is read from. */
const PROBE_FILE = ".model-probe"
const CLOSE_TIMEOUT_MS = 5_000

interface Probe { sessionId: string; configOptions: acp.SessionConfigOption[] }

interface CatalogAgent {
  kind: AgentKind
  sessionsRoot: () => string | null
  connect: () => Promise<{ connection: acp.ClientConnection; capabilities?: acp.AgentCapabilities }>
}

export function selectOptions(option: acp.SessionConfigOption): acp.SessionConfigSelectOption[] {
  if (option.type !== "select") return []
  return option.options.flatMap((value) => "group" in value ? value.options : [value])
}

export const selectConfig = (options: acp.SessionConfigOption[] | null | undefined, category: string) => options?.find((option) => option.category === category && option.type === "select")

function modelRow(choice: acp.SessionConfigSelectOption, thought: acp.SessionConfigOption | undefined): ModelOption {
  const row = { value: choice.value, label: choice.name, ...choice.description ? { description: choice.description } : {} }
  const efforts = thought ? selectOptions(thought).map((option) => ({ value: option.value, label: option.name })) : []
  if (!thought || !efforts.length) return { ...row, supportsEffort: false }
  return { ...row, supportsEffort: true, supportedReasoningEfforts: efforts, defaultReasoningEffort: String(thought.currentValue) }
}

export function createAcpModelCatalog(agent: CatalogAgent) {
  /** The read in flight, which every caller shares. */
  let reading: Promise<ModelOption[] | null> | undefined
  let kept: Probe | undefined
  /** Sessions nothing is known of any more: never read from again, and never mistaken for a later read's own. */
  const abandoned = new Set<string>()

  function probeFile(): string | null {
    const root = agent.sessionsRoot()
    return root ? join(root, PROBE_FILE) : null
  }

  function savedId(file: string): string | null {
    try { return readFileSync(file, "utf8").trim() || null } catch { return null }
  }

  function save(file: string, sessionId: string): void {
    if (savedId(file) === sessionId) return
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, sessionId, { mode: 0o600 })
    } catch (cause) { console.warn(`[${agent.kind}] could not save the model catalog session:`, cause) }
  }

  function abandon(sessionId: string): void {
    abandoned.add(sessionId)
    if (kept?.sessionId === sessionId) kept = undefined
    const file = probeFile()
    if (!file || savedId(file) !== sessionId) return
    try { rmSync(file, { force: true }) } catch (cause) { console.warn(`[${agent.kind}] could not forget the model catalog session:`, cause) }
  }

  /** Every model the agent offers, each with the thinking levels it reports once that model is selected. */
  async function list(signal: AbortSignal, using: (sessionId: string) => void): Promise<ModelOption[] | null> {
    const { connection, capabilities } = await agent.connect()
    signal.throwIfAborted()
    const { resume, close } = capabilities?.sessionCapabilities ?? {}
    const reopen = resume ? "session/resume" : capabilities?.loadSession ? "session/load" : null
    const file = reopen ? probeFile() : null
    const params: acp.NewSessionRequest = { cwd: tmpdir(), mcpServers: [] }

    /** Closed where the agent can. Awaited: a close still on its way would end the session for the read that reopens it. */
    const release = async (sessionId: string) => {
      if (!close) return
      const closed = connection.agent.request("session/close", { sessionId }).then(() => true, () => true)
      if (!await withTimeout(closed, CLOSE_TIMEOUT_MS, "session/close").catch(() => false)) abandon(sessionId)
    }
    const reopened = async (): Promise<Probe | null> => {
      const sessionId = file && savedId(file)
      if (!sessionId || !reopen || abandoned.has(sessionId)) return null
      using(sessionId)
      const request = { ...params, sessionId }
      const answer = await (reopen === "session/resume"
        ? connection.agent.request(reopen, request, { cancellationSignal: signal })
        : connection.agent.request(reopen, request, { cancellationSignal: signal })).catch(() => null)
      return answer && { sessionId, configOptions: answer.configOptions ?? [] }
    }
    const created = async (): Promise<Probe> => {
      signal.throwIfAborted()
      const answer = await connection.agent.request("session/new", params, { cancellationSignal: signal })
      return { sessionId: answer.sessionId, configOptions: answer.configOptions ?? [] }
    }

    // Selecting in a kept session asks it for its options again; one that offered no models is reopened instead.
    const reused = kept && (selectConfig(kept.configOptions, "model") || !reopen) ? kept : null
    const probe = reused ?? await reopened() ?? await created()
    using(probe.sessionId)
    if (signal.aborted) {
      abandon(probe.sessionId)
      void release(probe.sessionId)
      throw signal.reason
    }
    if (file) save(file, probe.sessionId)
    if (!close) kept = probe
    const select = async (option: acp.SessionConfigOption, value: string) => {
      probe.configOptions = (await connection.agent.request("session/set_config_option", { sessionId: probe.sessionId, configId: option.id, value }, { cancellationSignal: signal })).configOptions
    }
    try {
      const known = selectConfig(probe.configOptions, "model")
      if (known && reused) await select(known, String(known.currentValue))
      const model = selectConfig(probe.configOptions, "model")
      if (!model) return null
      const rows: ModelOption[] = []
      for (const choice of selectOptions(model)) {
        if (selectConfig(probe.configOptions, "model")?.currentValue !== choice.value) await select(model, choice.value)
        rows.push(modelRow(choice, selectConfig(probe.configOptions, "thought_level")))
      }
      return [{ value: "", label: "Provider default", supportsEffort: false }, ...rows]
    } catch (cause) {
      if (kept === probe) kept = undefined
      throw cause
    } finally {
      await release(probe.sessionId)
    }
  }

  return {
    /** Null when the agent offers no models, or cannot be asked now. */
    read(): Promise<ModelOption[] | null> {
      if (reading) return reading
      // A cancelled ACP request may still never settle, so the deadline ends the read itself.
      const signal = AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS)
      const expired = new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      let using: string | undefined
      const current: Promise<ModelOption[] | null> = Promise.race([list(signal, (sessionId) => { using = sessionId }), expired])
        .catch(() => { if (signal.aborted && using) abandon(using); return null })
        .finally(() => { if (reading === current) reading = undefined })
      reading = current
      return current
    },
    /** An agent's word on a session's options, which counts when the catalog is read from that session. */
    update(sessionId: string, configOptions: acp.SessionConfigOption[]): void {
      if (kept?.sessionId === sessionId) kept.configOptions = configOptions
    },
    /** The connection is gone, and with it any session kept open on it. */
    reset(): void {
      reading = undefined
      kept = undefined
    },
  }
}
