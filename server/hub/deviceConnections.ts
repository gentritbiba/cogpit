import { Agent as HttpAgent } from "node:http"
import { Agent as HttpsAgent } from "node:https"

/**
 * Connections to devices that outlive the pause between two switches. Node's
 * shared ones close after 5 s, and each new one costs two or three round
 * trips before its first request. For reads only: one left idle can have died
 * unnoticed, and only a read can be sent again.
 */
const KEEP_ALIVE = { keepAlive: true, timeout: 60_000, maxFreeSockets: 8 }
const httpAgent = new HttpAgent(KEEP_ALIVE)
const httpsAgent = new HttpsAgent(KEEP_ALIVE)

export function deviceReadAgent(tls: boolean | undefined): HttpAgent {
  return tls ? httpsAgent : httpAgent
}
