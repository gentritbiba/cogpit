import type { ConnectionStatus, Connector, ConnectorService } from "../../shared/contracts/connections"
import { actorsOf, isOnlyFor, turnOf } from "./actors"
import { audienceBeside, type SessionAudience } from "./audience"
import { connectionsDirectory, type ConnectionPerson } from "./directory"
import { ANSWER_WAIT_MS, askForService, askToConnect, askToShare } from "./prompts"
import { isAtWork, runtimeOf } from "./runtime"
import { connectionChanged, currentVault, knownTools, onConnectionChange, ownerFor, statusOf, toolsOf, vaultConnector } from "./service"
import { onSignInFailed, startLinkFor } from "./signIns"
import { connectorById, hasConsented, isOff, mayUse, recordConsent } from "./store"
import { forPerson, VaultError, type UpstreamResult, type UpstreamTool } from "./vault/types"

/** One tool call by one session's agent: whose login it runs with, and whether it may. */

function nameOf(userId: string): string {
  return connectionsDirectory().nameOf(userId)
}

/** Passes over the checks before a call that keeps having to wait is given up. */
const MAX_PASSES = 6

/** Listed for a service whose tools nobody has seen yet. */
export const CONNECT_TOOL = "cogpit_connect"

export interface ToolCall {
  sessionId: string
  /** The session's turn as the request came in, before anything was read of it. */
  turn: number
  connector: Connector
  service: ConnectorService
  tool: string
  args: Record<string, unknown>
  signal: AbortSignal
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => void
}

/** Why a call was not made, in a sentence its agent can pass on. */
class Refused extends Error {
  constructor(readonly reason: string, message: string) {
    super(message)
  }
}

export function toolResult(text: string, isError = false): UpstreamResult {
  return { content: [{ type: "text", text }], ...(isError && { isError }) }
}

// ── Who asks ─────────────────────────────────────────────────────────

/** The people the call is for, all of whom may use the connector; a personal one is for exactly one. */
async function askers({ sessionId, connector }: ToolCall): Promise<[ConnectionPerson, ...ConnectionPerson[]]> {
  // A bearer is good for the turn at hand: one kept from an agent that is done asks for nobody.
  if (!isAtWork(sessionId)) throw new Refused("not_running", "Nobody has asked for anything in this session right now.")
  const actors = await actorsOf(sessionId)
  if (actors.who === "unknown") throw new Refused("unknown_person", `Cogpit does not know who asked. Ask the person to send a message in this session, then try ${connector.name} again.`)
  if (actors.who === "guest") throw new Refused("guest", `${connector.name} cannot be used for a guest. Someone with a Cogpit account has to ask.`)
  if (actors.who === "gone") throw new Refused("no_access", "The person who asked no longer has access to this session.")
  const [first, ...rest] = actors.people
  if (!first) throw new Refused("unknown_person", "Cogpit does not know who asked.")
  const outside = actors.people.find(({ userId }) => !mayUse(connector, userId))
  if (outside) throw new Refused("not_allowed", `${nameOf(outside.userId)} may not use ${connector.name}. An admin decides who can.`)
  if (connector.kind === "personal" && rest.length > 0) {
    const names = actors.people.map(({ userId }) => nameOf(userId)).join(" and ")
    throw new Refused("two_people", `${names} both wrote in this turn, so personal accounts are paused until the next message. Finish without ${connector.name} and say so.`)
  }
  return [first, ...rest]
}

// ── Cards ────────────────────────────────────────────────────────────

type CardOutcome = "yes" | "no" | "late" | { failed: string }

interface SharedCard {
  waiters: number
  controller: AbortController
  outcome: Promise<CardOutcome>
}

const cards = new Map<string, SharedCard>()

/** Calls that need the same answer share one card, which goes once none waits for it. */
async function oneCard(key: string, signal: AbortSignal, raise: (signal: AbortSignal) => Promise<CardOutcome>): Promise<CardOutcome> {
  let card = cards.get(key)
  if (!card) {
    const controller = new AbortController()
    card = { waiters: 0, controller, outcome: raise(controller.signal).finally(() => cards.delete(key)) }
    cards.set(key, card)
  }
  const shared = card
  shared.waiters += 1
  try {
    return await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("The call was cancelled"))
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      shared.outcome.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    })
  } finally {
    shared.waiters -= 1
    if (shared.waiters === 0) shared.controller.abort()
  }
}

/** Until the person has signed in since `stale`, the login the call cannot use, or a sign-in of theirs to it failed. */
function waitForSignIn(call: ToolCall, person: ConnectionPerson, stale: ConnectionStatus): Promise<CardOutcome> {
  const { sessionId, connector } = call
  const owner = ownerFor(connector, person.userId)
  const connected = () => {
    const { state, connectedAt } = statusOf(connector.id, owner)
    return state === "connected" && (stale.state !== "connected" || connectedAt !== stale.connectedAt)
  }
  return oneCard(`connect ${sessionId} ${connector.id} ${person.userId}`, call.signal, async (signal) => {
    const settled = new AbortController()
    let failed: string | null = null
    const stopListening = onConnectionChange(() => {
      if (connected()) settled.abort()
    })
    const link = startLinkFor(connector, person.userId)
    // The service's page cannot tell this server's verdict, so a sign-in from this card's link that ends without a connection ends the wait.
    const stopFailures = onSignInFailed((failure) => {
      if (link.token === null || failure.link !== link.token) return
      failed = failure.message
      settled.abort()
    })
    try {
      if (connected()) return "yes"
      const answer = await askToConnect({
        sessionId,
        person,
        connector,
        signal: AbortSignal.any([signal, settled.signal, AbortSignal.timeout(ANSWER_WAIT_MS)]),
      }, stale.state !== "disconnected", link.url)
      if (connected()) return "yes"
      if (failed !== null) return { failed }
      return answer.action === "decline" ? "no" : "late"
    } finally {
      stopListening()
      stopFailures()
    }
  })
}

/** Until the login the call needs is there; whether that took a wait. `unusable`: the one that is there did not do. */
async function requireConnection(call: ToolCall, person: ConnectionPerson, unusable = false): Promise<boolean> {
  const { connector } = call
  if (connector.auth.type === "none") return false
  const status = statusOf(connector.id, ownerFor(connector, person.userId))
  if (status.state === "connected" && !unusable) return false
  if (connector.kind === "shared") {
    throw new Refused("shared_signed_out", `The team's ${connector.name} needs a sign-in. An admin signs in under Connections.`)
  }
  const outcome = await waitForSignIn(call, person, status)
  const name = nameOf(person.userId)
  if (outcome === "no") throw new Refused("declined", `${connector.name}: ${name} chose not to connect it now. Go on without it and do not ask again in this turn.`)
  if (outcome === "late") throw new Refused("not_connected", `${connector.name}: ${name} has not connected it yet. They can do it under Connections, then ask again.`)
  if (typeof outcome === "object") {
    throw new Refused("sign_in_failed", `${connector.name}: ${name}'s sign-in did not connect. ${outcome.failed} Tell them, and go on without it in this turn.`)
  }
  return true
}

/** Whom the person would let see what their accounts hold by using them here, unless they already do. */
async function unconsented({ sessionId, connector }: ToolCall, person: ConnectionPerson): Promise<SessionAudience | null> {
  if (connector.kind !== "personal") return null
  const audience = await audienceBeside(sessionId, person.userId)
  return audience && !hasConsented(sessionId, person.userId, audience.seenBy) ? audience : null
}

async function isConsented(call: ToolCall, person: ConnectionPerson): Promise<boolean> {
  return await unconsented(call, person) === null
}

/** Once per person and session others can see, and again when more people can; whether it was asked. */
async function requireConsent(call: ToolCall, person: ConnectionPerson): Promise<boolean> {
  const { sessionId, connector } = call
  const audience = await unconsented(call, person)
  if (!audience) return false
  const outcome = await oneCard(`share ${sessionId} ${person.userId}`, call.signal, async (signal) => {
    const answer = await askToShare({ sessionId, person, connector, signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WAIT_MS)]) }, audience)
    if (answer.action === "accept") recordConsent(sessionId, person.userId, audience.seenBy)
    if (answer.action === "accept") return "yes"
    return answer.action === "decline" ? "no" : "late"
  })
  if (outcome === "yes") return true
  throw new Refused("not_shared", `${nameOf(person.userId)} did not let this shared session use their own accounts. Go on without ${connector.name} and do not ask again in this turn.`)
}

// ── Tools ────────────────────────────────────────────────────────────

export function isReadOnly(tool: UpstreamTool): boolean {
  return tool.annotations?.readOnlyHint === true
}

export function allowsTool(connector: Pick<Connector, "tools">, service: string, tool: UpstreamTool): boolean {
  const { tools } = connector
  if (tools.mode === "all") return true
  if (tools.mode === "read") return isReadOnly(tool)
  return tools.tools.includes(`${service}/${tool.name}`)
}

/** Whether the tool is one an admin allows; true when the list changed under the check. */
async function requireTool(call: ToolCall, person: ConnectionPerson): Promise<boolean> {
  const { connector, service, tool } = call
  if (connector.tools.mode === "all") return false
  const owner = ownerFor(connector, person.userId)
  // As the vault has it now, which asks the service again once the list is old: what was read only may no longer be.
  const before = knownTools(connector, service.slug, owner)
  const listed = await toolsOf(connector, service.slug, owner)
  const known = listed?.find(({ name }) => name === tool)
  if (!known || !allowsTool(connector, service.slug, known)) {
    throw new Refused("tool_not_allowed", `An admin does not allow ${tool} of ${connector.name} here.`)
  }
  return JSON.stringify(before) !== JSON.stringify(listed)
}

// ── The call ─────────────────────────────────────────────────────────

function log({ sessionId, connector, service, tool }: ToolCall, person: ConnectionPerson | null, outcome: string, startedAt: number): void {
  connectionsDirectory().recordCall(person, {
    sessionId,
    agent: runtimeOf(sessionId)?.kind ?? null,
    connectorId: connector.id,
    connector: connector.name,
    service: service.slug,
    tool,
    login: connector.kind,
    outcome,
    ms: Date.now() - startedAt,
  })
}

/** Whether a call under way may go on as `person`'s: a service's form can wait long enough for that to change. */
async function stillMay(asked: ToolCall, turn: number, person: ConnectionPerson): Promise<boolean> {
  try {
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const call = refreshed(asked)
      const asker = await onlyAsker(call, turn, person)
      if (!await isConsented(call, asker)) return false
      if (await requireTool(call, asker)) continue
      if (unchanged(call, asker)) return true
    }
    return false
  } catch (error) {
    if (error instanceof Refused) return false
    throw error
  }
}

async function callUpstream(call: ToolCall, turn: number, person: ConnectionPerson): Promise<UpstreamResult> {
  const { sessionId, connector, service, tool, args, signal, onProgress } = call
  // A form is worth nothing once its call is over, whoever ended it.
  const over = new AbortController()
  try {
    return await currentVault().call(vaultConnector(connector), service.slug, ownerFor(connector, person.userId), { name: tool, arguments: args }, {
      signal,
      onProgress,
      onInput: async (input) => {
        const answer = await askForService({ sessionId, person, connector, signal: AbortSignal.any([signal, over.signal]) }, input)
        return answer.action === "accept" && !await stillMay(call, turn, person) ? { action: "cancel" } : answer
      },
    })
  } finally {
    over.abort()
  }
}

/** The call as the setup has it now. */
function refreshed(call: ToolCall): ToolCall {
  const connector = connectorById(call.connector.id)
  const service = connector?.services.find(({ slug }) => slug === call.service.slug)
  if (!connector || !service || !connector.enabled) throw new Refused("off", `An admin has turned ${call.connector.name} off.`)
  if (isOff(call.sessionId, connector.id)) throw new Refused("off", `${connector.name} is switched off in this session.`)
  return { ...call, connector, service }
}

/** Right now, at the moment of going on: the setup, the switch, the turn and everyone in it are what `call` was checked against. */
function unchanged(call: ToolCall, person: ConnectionPerson): boolean {
  if (turnOf(call.sessionId) !== call.turn || refreshed(call).connector !== call.connector) return false
  return isOnlyFor(call.sessionId, (userId) => call.connector.kind === "personal" ? userId === person.userId : mayUse(call.connector, userId))
}

/** The call's asker, who must be the one it began with: a turn that is over takes its calls with it. */
async function onlyAsker(call: ToolCall, turn: number, began: ConnectionPerson | null): Promise<ConnectionPerson> {
  const [person] = await askers(call)
  if (turnOf(call.sessionId) !== turn || (began !== null && person.userId !== began.userId)) {
    throw new Refused("turn_over", "The turn this was for is over.")
  }
  return person
}

/**
 * Everything the call must satisfy, asking for what it lacks. Whatever a wait
 * was for, the rest may have changed meanwhile, so all of it is checked again
 * until one pass over it waits for nothing.
 */
async function cleared(asked: ToolCall, turn: number, onPerson: (person: ConnectionPerson) => void): Promise<{ call: ToolCall; person: ConnectionPerson }> {
  let began: ConnectionPerson | null = null
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const call = refreshed(asked)
    const person = await onlyAsker(call, turn, began)
    began = person
    onPerson(person)
    if (await requireConsent(call, person)) continue
    if (await requireConnection(call, person)) continue
    if (call.tool !== CONNECT_TOOL && await requireTool(call, person)) continue
    if (unchanged(call, person)) return { call, person }
  }
  throw new Refused("unsettled", `Too much about ${asked.connector.name} changed while this waited. Try again.`)
}

/** Runs the call, asking for what it lacks. A refusal or failure is a result its agent reads; only a cancelled call throws. */
export async function callTool(asked: ToolCall): Promise<UpstreamResult> {
  const startedAt = Date.now()
  const { turn } = asked
  let call = asked
  let person: ConnectionPerson | null = null
  const clear = async () => {
    const ready = await cleared(asked, turn, (known) => { person = known })
    call = ready.call
    return ready
  }
  try {
    let ready = await clear()
    if (call.tool === CONNECT_TOOL) {
      await toolsOf(call.connector, call.service.slug, ownerFor(call.connector, ready.person.userId))
      return toolResult(`${call.connector.name} is connected. Its tools are available from the next message on.`)
    }
    let result: UpstreamResult
    try {
      result = await callUpstream(ready.call, turn, ready.person)
    } catch (error) {
      if (!(error instanceof VaultError) || (error.code !== "EXPIRED" && error.code !== "NOT_CONNECTED")) throw error
      // The login ended, or the connection has an address it was not given for: ask once, then call again.
      await connectionChanged(call.connector.id, ownerFor(call.connector, ready.person.userId))
      await requireConnection(ready.call, ready.person, true)
      ready = await clear()
      result = await callUpstream(ready.call, turn, ready.person)
    }
    log(call, person, result.isError ? "error" : "ok", startedAt)
    return result
  } catch (error) {
    if (call.signal.aborted) {
      log(call, person, "cancelled", startedAt)
      throw error
    }
    if (error instanceof Refused) {
      log(call, person, error.reason, startedAt)
      return toolResult(error.message, true)
    }
    log(call, person, "failed", startedAt)
    if (error instanceof VaultError) return toolResult(forPerson(error), true)
    console.error("[connections] A tool call failed:", error)
    return toolResult(`${call.connector.name} could not be reached.`, true)
  }
}
