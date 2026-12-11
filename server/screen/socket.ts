/**
 * The `/__screen` transport: each socket is relayed to the core's
 * `/v1/screen/stream`, with the mode the server owns enforced on the way:
 * input reaches the core only in `control`, and turning sharing off closes
 * every socket. The server adds `state` messages to what the core sends.
 */
import type { IncomingMessage } from "node:http"
import { WebSocket, type RawData } from "ws"

import type { ScreenClientMessage, ScreenHostState, ScreenServerMessage } from "../../shared/screen/types"
import { relayToCore, type CoreSocketRelay } from "../core"
import { mayActHostWide } from "../edition"
import type { AuthorizableSocketManager, SocketAuthorizer } from "../pty-authorization"
import { noteCoreStatus, SCREEN_DISABLED_MESSAGE, SCREEN_VIEW_ONLY_MESSAGE, screenStoppedBySystem } from "./service"
import { screenCallerFrom } from "./caller"
import { screenCoreTurn, screenReleasePending } from "./core"
import { screenMode, sharingGeneration } from "./settings"
import { addPerson, markPersonControl, onScreenState, recordScreenStart, removePerson, screenHostState, type ScreenOffNotice } from "./state"

const CORE_STREAM_PATH = "/v1/screen/stream"
const STREAM_PARAMS = ["display", "maxWidth", "maxHeight", "quality", "fps"]
const AUTHORIZATION_RECHECK_MS = 5_000
/** A viewer that has not answered the last ping by the next is gone, and its presence with it. */
const PING_MS = 15_000
const CLOSE_POLICY = 1008

interface ScreenConnection {
  ws: WebSocket
  relay: CoreSocketRelay | null
  /** State messages wait for the core's hello, which comes first on the stream. */
  greeted: boolean
  viewOnlyToldAt: number
  remote: boolean
  /** The sharing session the socket opened in. */
  admitted: number
}

function send(ws: WebSocket, message: ScreenServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

function streamPath(req: IncomingMessage): string {
  const query = new URL(req.url || "/", "http://localhost").searchParams
  const forwarded = new URLSearchParams()
  for (const name of STREAM_PARAMS) {
    const value = query.get(name)
    if (value !== null) forwarded.set(name, value)
  }
  return forwarded.size ? `${CORE_STREAM_PATH}?${forwarded}` : CORE_STREAM_PATH
}

function textMessage(data: RawData, isBinary: boolean): Record<string, unknown> | null {
  if (isBinary) return null
  try {
    const parsed = JSON.parse(data.toString()) as unknown
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export class ScreenSocketManager {
  private readonly connections = new Set<ScreenConnection>()
  private readonly timers = new Set<ReturnType<typeof setInterval>>()
  private readonly unsubscribe: () => void

  constructor(private readonly pingMs = PING_MS) {
    this.unsubscribe = onScreenState((state, notice) => this.broadcast(state, notice))
  }

  /** The shape `PtyAuthorizationController` hands connections to, with the upgrade request bound. */
  socketFor(req: IncomingMessage): AuthorizableSocketManager {
    return { handleConnection: (ws, authorize) => this.handleConnection(ws, req, authorize) }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage, authorize?: SocketAuthorizer): void {
    if (!mayActHostWide(req)) {
      ws.close(CLOSE_POLICY, "Screen control needs this computer's administrator")
      return
    }
    if (screenMode() === "off") {
      send(ws, { type: "error", code: "SCREEN_DISABLED", message: SCREEN_DISABLED_MESSAGE })
      ws.close(CLOSE_POLICY, "Screen sharing is off")
      return
    }

    const { label, device } = screenCallerFrom(req)
    const connection: ScreenConnection = { ws, relay: null, greeted: false, viewOnlyToldAt: 0, remote: Boolean(device), admitted: sharingGeneration() }
    const authorized = (touch: boolean): boolean => {
      if (!authorize) return true
      try {
        if (authorize(touch)) return true
      } catch {
        // Authorization checks fail closed.
      }
      connection.relay?.close(CLOSE_POLICY, "Session authorization expired")
      return false
    }

    connection.relay = relayToCore(ws, req, streamPath(req), {
      ready: async () => {
        await screenCoreTurn().catch(() => undefined)
      },
      toCore: (data, isBinary) => (authorized(true) ? this.toCore(connection, data, isBinary) : null),
      toClient: (data, isBinary) => {
        if (!authorized(false)) return false
        if (isBinary) return true
        const message = textMessage(data, isBinary)
        if (!connection.greeted) this.greet(connection, message)
        // The person stopped the capture from the system: sharing turns off now,
        // before the core's own close, and every viewer is told in order (broadcast).
        if (message?.type === "error" && message.code === "SCREEN_STOPPED") {
          const stopped = typeof message.message === "string" && message.message ? message.message : undefined
          // A failed save is logged where it happens.
          screenStoppedBySystem(connection.admitted, stopped).catch(() => undefined)
          return false
        }
        return true
      },
    })
    this.connections.add(connection)
    addPerson(connection, { label, ...(device ? { device } : {}) })

    const timers: ReturnType<typeof setInterval>[] = []
    const every = (ms: number, run: () => void) => {
      const timer = setInterval(run, ms)
      timer.unref?.()
      timers.push(timer)
      this.timers.add(timer)
    }
    if (authorize) every(AUTHORIZATION_RECHECK_MS, () => authorized(false))
    let answered = true
    ws.on("pong", () => {
      answered = true
    })
    every(this.pingMs, () => {
      if (!answered) return ws.terminate()
      answered = false
      ws.ping()
    })
    ws.once("close", () => {
      for (const timer of timers) {
        clearInterval(timer)
        this.timers.delete(timer)
      }
      this.connections.delete(connection)
      removePerson(connection)
    })
  }

  /**
   * Input goes on only in `control`; a viewer is told so, at most once a
   * second. The core gets the message as read here, so it judges the same one.
   */
  private toCore(connection: ScreenConnection, data: RawData, isBinary: boolean): string | null {
    const message = textMessage(data, isBinary) as Partial<ScreenClientMessage> | null
    if (!message) return null
    if (message.type !== "input") return JSON.stringify(message)
    // Before the core's hello the frame would wait in the relay's queue, past
    // this check, for however long the core takes; a viewer has nothing to aim at yet.
    if (!connection.greeted) return null
    if (screenMode() === "control") {
      // The core may still be letting go of earlier control, which would cancel this too.
      if (screenReleasePending()) return null
      markPersonControl(connection)
      return JSON.stringify(message)
    }
    const now = Date.now()
    if (now - connection.viewOnlyToldAt >= 1_000) {
      connection.viewOnlyToldAt = now
      send(connection.ws, { type: "error", code: "SCREEN_VIEW_ONLY", message: SCREEN_VIEW_ONLY_MESSAGE })
    }
    return null
  }

  /** After the core's hello, the viewer gets the state, and the hello's status is remembered. */
  private greet(connection: ScreenConnection, message: Record<string, unknown> | null): void {
    if (message?.type !== "hello") return
    connection.greeted = true
    const status = message.status as Parameters<typeof noteCoreStatus>[0] | undefined
    if (status && typeof status === "object") noteCoreStatus(status)
    recordScreenStart("person", connection.remote)
    setImmediate(() => send(connection.ws, { type: "state", state: screenHostState() }))
  }

  /**
   * Sharing turned off: every viewer gets why (`SCREEN_STOPPED` or
   * `SCREEN_DISABLED`), then the state, and only then is any closed, since a
   * close can run its handlers at once (Bun's ws does).
   */
  private broadcast(state: ScreenHostState, notice?: ScreenOffNotice): void {
    if (state.mode === "off") {
      const why = notice ?? { code: "SCREEN_DISABLED", message: SCREEN_DISABLED_MESSAGE }
      const closing = [...this.connections]
      this.connections.clear()
      for (const connection of closing) {
        send(connection.ws, { type: "error", ...why })
        send(connection.ws, { type: "state", state })
      }
      for (const connection of closing) connection.relay?.close(CLOSE_POLICY, "Screen sharing was turned off")
      return
    }
    for (const connection of this.connections) {
      if (connection.greeted) send(connection.ws, { type: "state", state })
    }
  }

  cleanup(): void {
    this.unsubscribe()
    for (const timer of this.timers) clearInterval(timer)
    this.timers.clear()
    for (const connection of this.connections) removePerson(connection)
    this.connections.clear()
  }
}
