import type { IncomingMessage, ServerResponse } from "node:http"

import { forwardToCore } from "../core"
import { markDecided, mayActHostWide } from "../edition"
import { HttpBodyError, readJsonBody, sendJson, type NextFn, type UseFn } from "../http"
import { streamScreenEvents } from "../screen/events"
import {
  isDirectScreenRequest,
  parseScreenInput,
  readScreenClipboard,
  requireScreenMode,
  ScreenRefusal,
  screenActorFrom,
  screenStatus,
  sendScreenInput,
  stopScreenSharing,
  takeScreenshot,
  writeScreenClipboard,
} from "../screen/service"
import { isScreenMode } from "../screen/settings"
import { screenHostState, setScreenMode } from "../screen/state"

const LOCAL_ONLY_MESSAGE = "Screen sharing settings change only on that computer, or in a browser signed in to it directly"

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void

function localOnly(req: IncomingMessage): void {
  if (!isDirectScreenRequest(req)) throw new ScreenRefusal(403, "SCREEN_SETTINGS_LOCAL_ONLY", LOCAL_ONLY_MESSAGE)
}

const MAX_CLIPBOARD_BODY_BYTES = 1024 * 1024 + 1024

/**
 * Screenshots and the clipboard are read whole rather than forwarded, so an
 * answer saying the person stopped the capture (`SCREEN_STOPPED`) turns sharing off.
 * A screenshot an agent asked for through the hub counts as its presence.
 */
async function screenshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
  requireScreenMode("view")
  const query = new URL(req.url || "/", "http://localhost").searchParams
  const number = (name: string) => (query.has(name) ? Number(query.get(name)) : undefined)
  const format = query.get("format")
  if (format !== null && format !== "jpeg" && format !== "png") throw new ScreenRefusal(400, "INVALID_REQUEST", "format must be jpeg or png")
  const shot = await takeScreenshot({
    display: query.get("display") ?? undefined,
    maxWidth: number("maxWidth"),
    maxHeight: number("maxHeight"),
    format: format ?? undefined,
    quality: number("quality"),
  }, screenActorFrom(req))
  res.writeHead(200, {
    "Content-Type": shot.contentType,
    "Content-Length": shot.image.length,
    "x-screen-display": shot.display,
    "x-screen-width": shot.width,
    "x-screen-height": shot.height,
    "x-screen-source-width": shot.sourceWidth,
    "x-screen-source-height": shot.sourceHeight,
  })
  res.end(shot.image)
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
    GET: async (_req, res) => sendJson(res, 200, { text: await readScreenClipboard() }),
    PUT: async (req, res) => {
      requireScreenMode("control")
      const { text } = await readJsonBody<{ text?: unknown }>(req, { maxBytes: MAX_CLIPBOARD_BODY_BYTES })
      if (typeof text !== "string") throw new ScreenRefusal(400, "INVALID_REQUEST", "text must be a string")
      await writeScreenClipboard(text)
      sendJson(res, 200, { text })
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
