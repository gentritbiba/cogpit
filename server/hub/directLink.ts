import { Agent, request, type RequestOptions } from "node:https"
import { isIPv4 } from "node:net"
import { networkInterfaces } from "node:os"
import type { DirectAccess } from "../../shared/contracts/hub"
import { getDeviceTokenLease } from "./device-client"
import { DEVICE_KEEP_ALIVE, deviceReadAgent } from "./deviceConnections"
import { onDeviceConnectionsInvalidated } from "./connection-invalidation"
import type { HubDevice } from "./registry"

/**
 * A device registered under a public name (a tunnel or proxy) is often on the
 * hub's own network. The hub asks it, over that trusted connection, where it
 * listens and with which certificate, and from then on talks to it directly.
 * Anything that goes wrong drops the link, and requests take the registered
 * route until a later check finds the device again.
 */

/** Time for a direct connection to open, before the registered route is used instead. */
export const DIRECT_CONNECT_MS = 1_000
/** How long a device that was not found stays on its registered route before it is looked for again. */
const RECHECK_MS = 30_000
const ANSWER_MS = 5_000
const MAX_ADDRESSES = 16
const MAX_ANSWER_BYTES = 64 * 1024
const PRIVATE_ADDRESS = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/

export interface DirectLink {
  host: string
  port: number
  /** Keeps connections between reads; anything else opens its own with `tls`. */
  agent: Agent
  tls: { ca: string; checkServerIdentity: () => undefined }
}

interface LinkState {
  /** The registry record and hub network this was found out for. */
  scope: string
  link: DirectLink | null
  checkedAt: number
}

const states = new Map<string, LinkState>()

function hubNetwork(): string {
  return Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address).join()
}

/** Ends what the link carries too: on another network it would hang until it timed out. */
function forget(deviceId: string): void {
  states.get(deviceId)?.link?.agent.destroy()
  states.delete(deviceId)
}

onDeviceConnectionsInvalidated(forget)

/** The direct route to `device`, if one is known to work. Without one, looks for it in the background. */
export function directLink(device: HubDevice): DirectLink | null {
  if (!device.tls || device.auth !== "password") return null
  const scope = `${device.host}:${device.port}:${device.connectionRevision ?? 0}|${hubNetwork()}`
  const known = states.get(device.id)
  if (known?.scope === scope && (known.link || Date.now() - known.checkedAt < RECHECK_MS)) return known.link
  forget(device.id)
  const state: LinkState = { scope, link: null, checkedAt: Date.now() }
  states.set(device.id, state)
  void findLink(device).then((link) => {
    if (states.get(device.id) === state) state.link = link
    else link?.agent.destroy()
  }, () => {})
  return null
}

/** Stop using a link that failed; it is looked for again after a while. What it already carries runs on. */
export function dropDirectLink(deviceId: string, link: DirectLink): void {
  const state = states.get(deviceId)
  if (state?.link !== link) return
  state.link = null
  state.checkedAt = Date.now()
}

async function findLink(device: HubDevice): Promise<DirectLink | null> {
  const { token } = await getDeviceTokenLease(device)
  const info = await getJson({
    hostname: device.host,
    port: device.port,
    path: "/api/network-info",
    agent: deviceReadAgent(true),
    headers: { Authorization: `Bearer ${token}` },
  }) as { direct?: DirectAccess }
  const direct = info.direct
  if (!direct || !Number.isInteger(direct.port) || typeof direct.cert !== "string" || !Array.isArray(direct.addresses)) return null
  const tls = { ca: direct.cert, checkServerIdentity: () => undefined }
  const agent = new Agent({ ...DEVICE_KEEP_ALIVE, ...tls })
  const candidates = direct.addresses.filter((address) => isIPv4(address) && PRIVATE_ADDRESS.test(address)).slice(0, MAX_ADDRESSES)
  try {
    // Only the holder of the certificate's key can answer, so the first to do so is the device.
    const host = await Promise.any(candidates.map(async (address) => {
      await getJson({ hostname: address, port: direct.port, path: "/api/hello", agent }, DIRECT_CONNECT_MS)
      return address
    }))
    return { host, port: direct.port, agent, tls }
  } catch {
    agent.destroy()
    return null
  }
}

function getJson(options: RequestOptions, timeoutMs = ANSWER_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ ...options, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      const chunks: Buffer[] = []
      let length = 0
      res.on("data", (chunk: Buffer) => {
        length += chunk.length
        if (length > MAX_ANSWER_BYTES) req.destroy(new Error("Answer too long"))
        else chunks.push(chunk)
      })
      res.once("error", reject)
      res.once("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`)
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.once("error", reject)
    req.end()
  })
}
