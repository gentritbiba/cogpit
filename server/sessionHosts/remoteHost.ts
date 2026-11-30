import { DeviceUnreachableError } from "../hub/device-client"
import { DeviceRequestError, deviceJson } from "../hub/deviceRequest"
import { getDevice, type HubDevice } from "../hub/registry"
import type { PendingInput } from "../agents/pendingInput"
import type { CommandReceipt } from "../../shared/contracts/orchestration"
import type { SessionResult } from "../lib/sessionResult"
import type { SessionState, WaitResult } from "../lib/sessionWait"
import { startFields, type HostProject, type SessionAddress, type SessionHost } from "./types"

/**
 * Sessions on a device registered with the hub, driven through the same
 * endpoints the session CLI uses locally. Every call asks the device to answer
 * for itself only, so two Cogpits registered with each other never bounce an
 * unknown session between them.
 */

export const SESSION_SCOPE_HEADER = "x-cogpit-session-scope"
const LOCAL_SCOPE = { [SESSION_SCOPE_HEADER]: "local" }

/** Session control needs the device to run a Cogpit with these endpoints. */
const SESSION_API_VERSION = 1

/** How long a device may be silent before a wait gives up on it for this poll. */
const RETRY_DELAY_MS = 2000
const WAIT_GRACE_MS = 30_000
const CREATE_TIMEOUT_MS = 60_000
const CREATE_ATTEMPTS = 3

const sessionApiChecked = new Map<string, number>()
const durableApiChecked = new Map<string, number>()

function connectionKey(device: HubDevice): number {
  return device.connectionRevision ?? 0
}

function unreachable(sessionId: string, error: unknown): SessionState {
  return {
    sessionId,
    outcome: "unreachable",
    live: false,
    running: false,
    waiting: [],
    error: error instanceof Error ? error.message : String(error),
  }
}

const isParked = (command: CommandReceipt) => (command.state as string) === "unknown"

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

function registered(deviceId: string): HubDevice {
  const found = getDevice(deviceId)
  if (!found) throw new DeviceRequestError(deviceId, 404, `Device "${deviceId}" is no longer registered`, "UNKNOWN_DEVICE")
  return found
}

/** Refuse a device whose Cogpit predates the session endpoints, naming the fix. */
export async function ensureSessionApi(deviceId: string): Promise<void> {
  const current = registered(deviceId)
  if (sessionApiChecked.get(deviceId) === connectionKey(current)) return
  const hello = await deviceJson<{ version?: string; sessionApi?: number }>(deviceId, "GET", "/api/hello")
  if ((hello.sessionApi ?? 0) < SESSION_API_VERSION) {
    throw new DeviceRequestError(
      deviceId,
      426,
      `${current.name} runs Cogpit ${hello.version ?? "(unknown version)"}, which cannot run sessions for another machine. Update it first.`,
      "DEVICE_TOO_OLD",
    )
  }
  sessionApiChecked.set(deviceId, connectionKey(current))
}

async function ensureDurableApi(deviceId: string): Promise<void> {
  const current = registered(deviceId)
  if (durableApiChecked.get(deviceId) === connectionKey(current)) return
  const hello = await deviceJson<{ sessionApi?: number }>(deviceId, "GET", "/api/hello")
  if ((hello.sessionApi ?? 0) < 2) throw new DeviceRequestError(deviceId, 426, `Update ${current.name} to support durable command delivery. No automatic send retry was made.`, "DEVICE_TOO_OLD")
  durableApiChecked.set(deviceId, connectionKey(current))
}

export function createRemoteHost(deviceId: string): SessionHost {
  async function call<T>(method: string, path: string, body?: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    await ensureSessionApi(deviceId)
    return deviceJson<T>(deviceId, method, path, body, { ...options, headers: LOCAL_SCOPE })
  }

  const encoded = (sessionId: string) => encodeURIComponent(sessionId)

  /**
   * A session's open messages, once none is left `unknown`: an older Cogpit
   * parks a message it lost track of there, and holds back every message
   * after it until it is told the outcome. Checked before a message joins the
   * queue, since whoever sent it may not look again.
   */
  async function openMessages(sessionId: string): Promise<CommandReceipt[]> {
    const list = async () => (await call<{ commands: CommandReceipt[] }>("GET", `/api/session-commands?sessionId=${encoded(sessionId)}`)).commands
    const commands = await list()
    const parked = commands.filter(isParked)
    if (!parked.length) return commands
    // Another reader may settle the same message first, so what the device says afterwards decides.
    for (const { id } of parked) await call("POST", "/api/session-commands", { action: "resolve", commandId: id, disposition: "completed", sessionId }).catch(() => {})
    const settled = await list()
    if (settled.some(isParked)) throw parkedError()
    return settled
  }
  const parkedError = () => new DeviceRequestError(deviceId, 409, `${registered(deviceId).name} lost track of a message and holds back the ones after it. Update Cogpit there.`, "DEVICE_TOO_OLD")

  return {
    id: deviceId,
    get name() {
      return getDevice(deviceId)?.name ?? deviceId
    },
    remote: true,
    async transition(input) { await ensureDurableApi(deviceId); return call("POST", "/api/conversation-transition", input) },

    /**
     * The device may still be starting a session when the answer is lost, so
     * a lost answer is asked again with the same request id, which the device
     * resolves to that one session instead of starting another.
     */
    async create(input) {
      if (input.instanceId && input.instanceId !== "default") await ensureDurableApi(deviceId)
      const body = { ...startFields(input), requestId: input.requestId }
      for (let attempt = 1; ; attempt++) {
        try {
          const started = await call<{ sessionId: string; dirName: string }>(
            "POST", "/api/create-and-send", body, { timeoutMs: CREATE_TIMEOUT_MS },
          )
          return { sessionId: started.sessionId, dirName: started.dirName }
        } catch (error) {
          if (!(error instanceof DeviceUnreachableError) || attempt >= CREATE_ATTEMPTS) throw error
          await sleep(RETRY_DELAY_MS)
        }
      }
    },

    async send(sessionId, message, { interrupt = false, commandId, intent, onlyWhileRunning, notification } = {}) {
      if (commandId) await ensureDurableApi(deviceId)
      if (notification || onlyWhileRunning) {
        const hello = await deviceJson<{ crewChat?: number }>(deviceId, "GET", "/api/hello")
        if ((hello.crewChat ?? 0) < 1) throw new DeviceRequestError(deviceId, 426, `Update ${registered(deviceId).name} to receive crew chat notifications.`, "DEVICE_TOO_OLD")
      }
      if (commandId) await openMessages(sessionId)
      return call("POST", "/api/session-send", { sessionId, message, interrupt, commandId, intent, ...(onlyWhileRunning ? { onlyWhileRunning: true } : {}), ...(notification ? { notification: true } : {}) })
    },

    async receipt(commandId, _req, waitMs) {
      await ensureDurableApi(deviceId)
      const deadline = Date.now() + (waitMs ?? 0)
      const read = async () => (await call<{ receipt: CommandReceipt }>("GET", `/api/command-receipt?commandId=${encodeURIComponent(commandId)}`)).receipt
      for (;;) {
        let receipt: CommandReceipt
        try {
          receipt = await read()
          if (isParked(receipt)) {
            await openMessages(receipt.sessionId)
            receipt = await read()
            if (isParked(receipt)) throw parkedError()
          } else if (receipt.state === "queued") await openMessages(receipt.sessionId)
        } catch (error) {
          if (error instanceof DeviceRequestError && error.status === 404 && error.code !== "UNKNOWN_DEVICE") return null
          throw error
        }
        if (waitMs === undefined || ["completed", "failed", "held", "cancelled"].includes(receipt.state) || Date.now() >= deadline) return receipt
        await sleep(Math.min(500, deadline - Date.now()))
      }
    },

    async state(sessionId) {
      try {
        return await call<SessionState>("GET", `/api/session-status/${encoded(sessionId)}`)
      } catch (error) {
        if (error instanceof DeviceRequestError && error.status === 404 && error.code !== "UNKNOWN_DEVICE") {
          return { sessionId, outcome: "not_found", live: false, running: false, waiting: [] }
        }
        if (error instanceof DeviceUnreachableError) return unreachable(sessionId, error)
        throw error
      }
    },

    /**
     * One long poll on the device, repeated while it cannot be reached so a
     * network blip does not end the wait early. A device that stays silent
     * until the deadline reports its sessions as unreachable.
     */
    async wait(sessionIds, { mode, timeoutMs, signal }) {
      const deadline = Date.now() + timeoutMs
      let lastError: unknown
      for (;;) {
        const remainingMs = Math.max(0, deadline - Date.now())
        try {
          return await call<WaitResult>("POST", "/api/session-wait", {
            sessionIds,
            mode,
            timeout: remainingMs / 1000,
          }, { signal, timeoutMs: remainingMs + WAIT_GRACE_MS })
        } catch (error) {
          if (!(error instanceof DeviceUnreachableError)) throw error
          lastError = error
        }
        if (signal?.aborted || Date.now() + RETRY_DELAY_MS >= deadline) {
          return { timedOut: true, sessions: sessionIds.map((id) => unreachable(id, lastError)) }
        }
        await sleep(RETRY_DELAY_MS, signal)
      }
    },

    async result(sessionId, turn) {
      try {
        const query = turn === undefined ? "" : `?turn=${turn}`
        return await call<SessionResult>("GET", `/api/session-result/${encoded(sessionId)}${query}`)
      } catch (error) {
        if (error instanceof DeviceRequestError && error.status === 404 && error.code !== "UNKNOWN_DEVICE") return null
        throw error
      }
    },

    async respond(sessionId, requestId, response, { commandId } = {}) {
      if (commandId) await ensureDurableApi(deviceId)
      const { answered } = await call<{ answered: PendingInput }>("POST", "/api/session-respond", {
        sessionId,
        requestId,
        commandId,
        ...response,
      })
      return answered
    },

    async interrupt(sessionId) {
      return (await call<{ success: boolean }>("POST", "/api/interrupt-session", { sessionId })).success
    },

    async queue(sessionId, action) {
      await ensureDurableApi(deviceId)
      // Settling a lost message lets the ones behind it run, so a cancel goes first.
      if (!action || action.action !== "cancel") {
        const open = await openMessages(sessionId)
        if (!action) return open
      }
      return (await call<{ commands: CommandReceipt[] }>("POST", "/api/session-commands", { ...action, sessionId })).commands
    },

    async stop(sessionId) {
      return (await call<{ success: boolean }>("POST", "/api/stop-session", { sessionId, cancelQueued: true })).success
    },

    async has(sessionId) {
      const state = await this.state(sessionId)
      return state.outcome !== "not_found" && state.outcome !== "unreachable"
    },

    async address(sessionId) {
      try {
        return await call<SessionAddress>("GET", `/api/find-session/${encoded(sessionId)}`)
      } catch (error) {
        if (error instanceof DeviceRequestError && error.status === 404 && error.code !== "UNKNOWN_DEVICE") return null
        throw error
      }
    },

    projects() {
      return call<HostProject[]>("GET", "/api/projects")
    },
  }
}
