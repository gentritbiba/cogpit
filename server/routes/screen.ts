import type { IncomingMessage, ServerResponse } from "node:http"

import { forwardToCore } from "../core"
import { markDecided, mayActHostWide } from "../edition"
import { HttpBodyError, readJsonBody, sendJson, type NextFn, type UseFn } from "../http"
import { streamScreenEvents } from "../screen/events"
import {
  isDirectScreenRequest,
  parseScreenInput,
  requireScreenMode,
  ScreenRefusal,
  screenActorFrom,
  screenStatus,
  sendScreenInput,
  stopScreenSharing,
} from "../screen/service"
import { isScreenMode } from "../screen/settings"
import { noteAgent, screenHostState, setScreenMode } from "../screen/state"

const LOCAL_ONLY_MESSAGE = "Screen sharing settings change only on that computer, or in a browser signed in to it directly"

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void

function localOnly(req: IncomingMessage): void {
  if (!isDirectScreenRequest(req)) throw new ScreenRefusal(403, "SCREEN_SETTINGS_LOCAL_ONLY", LOCAL_ONLY_MESSAGE)
}

/** A screenshot an agent asked for through the hub counts as its presence once it is sent. */
function screenshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
  requireScreenMode("view")
  const actor = screenActorFrom(req)
  if (actor.sessionId) {
    const sessionId = actor.sessionId
    res.once("finish", () => {
      if (res.statusCode < 400) noteAgent({ ...actor, sessionId })
    })
  }
  return forwardToCore(req, res, "/v1/screen/screenshot")
}

const ROUTES: Record<string, Partial<Record<string, Handler>>> = {
  "/status": {
    GET: async (_req, res) => sendJson(res, 200, await screenStatus()),
  },
  "/events": {
    GET: streamScreenEvents,
  },
  "/settings": {
    PUT: async (req, res) => {
      localOnly(req)
      const { mode } = await readJsonBody<{ mode?: unknown }>(req)
      if (!isScreenMode(mode)) throw new ScreenRefusal(400, "INVALID_REQUEST", "mode must be off, view or control")
      await setScreenMode(mode)
      sendJson(res, 200, screenHostState())
    },
  },
  "/permissions": {
    POST: (req, res) => {
      localOnly(req)
      requireScreenMode("view")
      return forwardToCore(req, res, "/v1/screen/permissions")
    },
  },
  "/screenshot": {
    GET: screenshot,
  },
  "/input": {
    POST: async (req, res) => {
      requireScreenMode("control")
      await sendScreenInput(parseScreenInput(await readJsonBody(req)), screenActorFrom(req))
      res.statusCode = 204
      res.end()
    },
  },
  "/clipboard": {
    GET: (req, res) => {
      requireScreenMode("control")
      return forwardToCore(req, res, "/v1/screen/clipboard")
    },
    PUT: (req, res) => {
      requireScreenMode("control")
      return forwardToCore(req, res, "/v1/screen/clipboard")
    },
  },
  "/stop": {
    POST: async (_req, res) => {
      await stopScreenSharing()
      sendJson(res, 200, screenHostState())
    },
  },
}

/**
 * `/api/screen/*`: this computer's screen, for whoever may act host-wide on it.
 * The mode is enforced here; the core behind it knows nothing of it. Status,
 * events, settings and Stop answer in every mode, so the banner and Settings
 * work while sharing is off.
 */
export function registerScreenRoutes(use: UseFn): void {
  use("/api/screen", async (req: IncomingMessage, res: ServerResponse, next: NextFn) => {
    const path = new URL(req.url || "/", "http://localhost").pathname
    const handler = ROUTES[path]?.[req.method ?? "GET"]
    if (!handler) return next()
    markDecided(req)
    if (!mayActHostWide(req)) return sendJson(res, 403, { error: "Screen control needs this computer's administrator", code: "SCREEN_FORBIDDEN" })
    try {
      await handler(req, res)
    } catch (error) {
      if (res.headersSent) return
      if (error instanceof ScreenRefusal) return sendJson(res, error.status, { error: error.message, code: error.code })
      if (error instanceof HttpBodyError) return sendJson(res, error.statusCode, { error: error.message, code: "INVALID_REQUEST" })
      throw error
    }
  })
}
