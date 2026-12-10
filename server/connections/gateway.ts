import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { isRecord } from "../../shared/objects"
import { HttpBodyError, readJsonBody, sendJson } from "../http"
import { isTrustedDirectLocalRequest } from "../security"
import type { Connector, ConnectorService } from "../../shared/contracts/connections"
import { actorsOf, isStarting, turnOf } from "./actors"
import { audienceBeside } from "./audience"
import { allowsTool, callTool, CONNECT_TOOL } from "./calls"
import { connectionsDirectory } from "./directory"
import { serviceByName, sessionSoon } from "./launches"
import { isAtWork } from "./runtime"
import { knownTools, toolsOf, usableLogin } from "./service"
import { hasConsented, isOff, mayUse } from "./store"
import type { CredentialOwner, UpstreamTool } from "./vault/types"

/**
 * The MCP server agents talk to, one name per connected service, stateless
 * over Streamable HTTP. Only an agent this server started holds a bearer, and
 * only a request from this machine is answered.
 */

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"]
const MAX_BODY_BYTES = 25 * 1024 * 1024
const KEEPALIVE_MS = 15_000
/** Agents give a server ten seconds to list its tools. */
const FIRST_LIST_WAIT_MS = 6_000

type Id = string | number

function bearerOf(req: IncomingMessage): string | null {
  return /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null
}

function instructions(connector: Connector): string {
  const whose = connector.kind === "shared" ? "the team's shared account" : "the account of whoever asked"
  return [
    `${connector.name}, used with ${whose}.`,
    "Choose the tool that matches what was asked: sensitive ones pause by themselves until the person approves.",
    "If a call says an account is not connected, or that the person declined, tell them and stop. Do not retry it or work around it unless they ask again.",
  ].join(" ")
}

function connectTool(connector: Connector): UpstreamTool {
  return {
    name: CONNECT_TOOL,
    description: `Use it when ${connector.name} is needed: it asks the person to connect their ${connector.name} account, or says why ${connector.name} will not work with the one they connected. Its tools appear after that.`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  }
}

/** The login a list may be asked with: what the people whose turn it is may call with, when that is one login they let the session use. */
async function listOwner(sessionId: string, connector: Connector): Promise<CredentialOwner | null> {
  const actors = await actorsOf(sessionId)
  if (actors.who !== "people" || !actors.people.every(({ userId }) => mayUse(connector, userId))) return null
  const { userId } = actors.people[0]!
  if (connector.kind === "personal") {
    if (actors.people.length !== 1) return null
    const audience = await audienceBeside(sessionId, userId)
    if (audience && !hasConsented(sessionId, userId, audience.seenBy)) return null
  }
  return usableLogin(connector, userId)
}

/** Whether the session has anyone the connection is for: whoever its turn is for, or its owner. */
async function isFor(sessionId: string, connector: Connector): Promise<boolean> {
  if (connector.audience.everyone) return true
  const actors = await actorsOf(sessionId)
  const ownerId = connectionsDirectory().session(sessionId)?.ownerId
  return (actors.who === "people" && actors.people.some(({ userId }) => mayUse(connector, userId)))
    || (ownerId !== undefined && mayUse(connector, ownerId))
}

async function listTools(sessionId: string, connector: Connector, service: ConnectorService): Promise<UpstreamTool[]> {
  if (!connector.enabled || isOff(sessionId, connector.id) || !await isFor(sessionId, connector)) return []
  // Nobody's own list is read, or asked for, once their turn is over.
  const owner = isAtWork(sessionId) || isStarting(sessionId) ? await listOwner(sessionId, connector) : null
  // A list seen before answers at once; the new one is for next time.
  const listing = toolsOf(connector, service.slug, owner).catch(() => null)
  const tools = knownTools(connector, service.slug, owner) ?? await Promise.race([listing, new Promise<null>((resolve) => { setTimeout(() => resolve(null), FIRST_LIST_WAIT_MS).unref() })])
  return tools === null ? [connectTool(connector)] : tools.filter((tool) => allowsTool(connector, service.slug, tool))
}

/** Calls under way by client and request id, for an agent that says it gave one up. */
const underWay = new Map<string, Map<string, AbortController>>()

function track(client: string, id: Id, aborted: AbortController): () => void {
  const calls = underWay.get(client) ?? new Map<string, AbortController>()
  underWay.set(client, calls)
  const key = JSON.stringify(id)
  calls.set(key, aborted)
  return () => {
    if (calls.get(key) === aborted) calls.delete(key)
    if (calls.size === 0 && underWay.get(client) === calls) underWay.delete(client)
  }
}

const WATCH_MS = 2_000

/**
 * Abort once nobody waits for the call any more. Not every runtime's server
 * notices a client that went away, so the session is watched as well: a turn
 * that is over waits for nothing.
 */
function watched(res: ServerResponse, sessionId: string, aborted: AbortController): () => void {
  res.on("close", () => aborted.abort())
  let idle = 0
  const timer = setInterval(() => {
    idle = isAtWork(sessionId) ? 0 : idle + 1
    if (idle >= 2 || res.destroyed || res.socket?.destroyed) aborted.abort()
  }, WATCH_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** Answers on an event stream, so a call that waits for someone is never mistaken for a dead connection. */
function openStream(res: ServerResponse): { send(message: unknown): void; close(): void } {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" })
  res.write(": open\n\n")
  const keepalive = setInterval(() => res.write(": waiting\n\n"), KEEPALIVE_MS)
  return {
    send: (message) => { res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`) },
    close: () => {
      clearInterval(keepalive)
      res.end()
    },
  }
}

async function answerCall(
  res: ServerResponse,
  id: Id,
  params: Record<string, unknown>,
  target: { sessionId: string; turn: number; connector: Connector; service: ConnectorService },
  client: string,
): Promise<void> {
  const { name, arguments: args } = params
  if (typeof name !== "string" || (args !== undefined && !isRecord(args))) {
    sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: "Expected a tool name and arguments" } })
    return
  }
  const meta = isRecord(params._meta) ? params._meta : {}
  const token = typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : null
  const aborted = new AbortController()
  const stopWatching = watched(res, target.sessionId, aborted)
  const untrack = track(client, id, aborted)
  const stream = openStream(res)
  try {
    const result = await callTool({
      ...target,
      tool: name,
      args: args ?? {},
      signal: aborted.signal,
      ...(token !== null && { onProgress: (progress) => stream.send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, ...progress } }) }),
    })
    stream.send({ jsonrpc: "2.0", id, result })
  } catch {
    // Only a cancelled call throws, and nobody is left to read its answer.
  } finally {
    stopWatching()
    untrack()
    stream.close()
  }
}

/** `name` is the path below the gateway's mount. */
export async function handleGatewayRequest(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
  if (!isTrustedDirectLocalRequest(req)) return sendJson(res, 404, { error: "Not found" })
  const token = bearerOf(req)
  const sessionId = token === null ? null : await sessionSoon(token)
  if (sessionId === null) return sendJson(res, 401, { error: "Unknown connection" })
  const turn = turnOf(sessionId)
  if (connectionsDirectory().lockedOut()) return sendJson(res, 403, { error: "The license keeps members out" })
  const found = serviceByName(name)
  if (!found) return sendJson(res, 404, { error: "No such connection" })
  // Which client of the session this is, as `initialize` named it: request ids count per client.
  const client = JSON.stringify([token, name, req.headers["mcp-session-id"] ?? ""])
  if (req.method === "DELETE") {
    for (const aborted of underWay.get(client)?.values() ?? []) aborted.abort()
    return sendJson(res, 200, {})
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, DELETE")
    return sendJson(res, 405, { error: "Use POST" })
  }

  let body: unknown
  try {
    body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES })
  } catch (error) {
    if (!(error instanceof HttpBodyError)) throw error
    return sendJson(res, error.statusCode, { jsonrpc: "2.0", id: null, error: { code: -32700, message: error.message } })
  }
  if (!isRecord(body) || body.jsonrpc !== "2.0") return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } })
  const { id, method } = body
  if (method === "notifications/cancelled" && isRecord(body.params)) underWay.get(client)?.get(JSON.stringify(body.params.requestId))?.abort()
  // A notification or an answer: nothing here waits for one.
  if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) {
    res.statusCode = 202
    res.end()
    return
  }
  const params = isRecord(body.params) ? body.params : {}
  const reply = (result: unknown) => sendJson(res, 200, { jsonrpc: "2.0", id, result })
  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion
      res.setHeader("Mcp-Session-Id", randomUUID())
      return reply({
        protocolVersion: typeof asked === "string" && PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
        capabilities: { tools: {} },
        serverInfo: { name: found.service.slug, title: found.connector.name, version: "1" },
        instructions: instructions(found.connector),
      })
    }
    case "ping":
      return reply({})
    case "tools/list":
      return reply({ tools: await listTools(sessionId, found.connector, found.service) })
    case "tools/call":
      return answerCall(res, id, params, { sessionId, turn, ...found }, client)
    default:
      return sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })
  }
}
