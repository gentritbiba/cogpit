import { IncomingMessage } from "node:http"
import { Socket } from "node:net"

/** A request the server makes on its own behalf. Some Bun versions leave `headers` undefined on a bare one. */
export function syntheticRequest(method?: string, url?: string): IncomingMessage {
  const request = new IncomingMessage(new Socket())
  request.headers = {}
  if (method) request.method = method
  if (url) request.url = url
  return request
}
