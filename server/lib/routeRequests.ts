import type { IncomingMessage } from "node:http"
import { isRecord } from "../../shared/objects"
import { HttpBodyError, readJsonBody, type Middleware } from "../http"
import { ErrorCodes, RouteError, sendError } from "./routeError"

/**
 * Request plumbing for routes whose handlers throw what they refuse:
 * `answeringRefusals` turns it into the error response.
 */

export function invalidRequest(message: string): RouteError {
  return new RouteError(400, ErrorCodes.INVALID_REQUEST, message)
}

/** The answer a thrown refusal stands for; null for anything else. */
export function routeRefusal(error: unknown): RouteError | null {
  if (error instanceof RouteError) return error
  if (error instanceof HttpBodyError) return new RouteError(error.statusCode, ErrorCodes.INVALID_REQUEST, error.message)
  return null
}

/** Run a handler, answering the refusals `refusalFor` knows; anything else goes on to the router's error handling. */
export function answeringRefusals(handler: Middleware, refusalFor: (error: unknown) => RouteError | null = routeRefusal): Middleware {
  return async (req, res, next) => {
    try {
      await handler(req, res, next)
    } catch (error) {
      const refusal = refusalFor(error)
      if (!refusal) throw error
      sendError(res, refusal)
    }
  }
}

/**
 * The decoded segments of the path below the route's mount; null when one is
 * not valid percent-encoding. Dot segments stay literal, as the router leaves them.
 */
export function pathSegments(url: string | undefined): string[] | null {
  try {
    return (url || "/").split("?")[0].split("/").filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
}

export async function readObjectBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req)
  if (!isRecord(body)) throw invalidRequest("Expected a JSON object")
  return body
}
