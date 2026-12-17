import type { IncomingMessage, ServerResponse } from "node:http"

import { forwardToCore } from "../core"
import { originalSearch } from "../core/forward"
import { markDecided, mayActHostWide } from "../edition"
import { HttpBodyError, MAX_REQUEST_BODY_BYTES, readJsonBody, sendJson, type NextFn, type UseFn } from "../http"
import { ErrorCodes } from "../lib/routeError"
import { screenCallerFrom } from "../screen/caller"
import { streamScreenEvents } from "../screen/events"
import {
  isDirectScreenRequest,
  parseScreenInput,
  readScreenClipboard,
  requireScreenMode,
  ScreenRefusal,
  screenStatus,
  sendScreenInput,
  stopScreenSharing,
  takeScreenshot,
  wakeScreenDisplay,
  whenScreenCallMayGo,
  writeScreenClipboard,
} from "../screen/service"
import { isScreenMode } from "../screen/settings"
import { screenAdmission, screenHostState, setScreenMode } from "../screen/state"

const LOCAL_ONLY_MESSAGE = "Screen sharing settings change only on that computer, or in a browser signed in to it directly"

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void

function localOnly(req: IncomingMessage): void {
  if (!isDirectScreenRequest(req)) throw new ScreenRefusal(403, "SCREEN_SETTINGS_LOCAL_ONLY", LOCAL_ONLY_MESSAGE)
}

/** The core's own limit on clipboard text, in UTF-8 bytes. */
const MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024

/**
 * Screenshots and the clipboard are read whole rather than forwarded, so an
 * answer saying the person stopped the capture (`SCREEN_STOPPED`) turns sharing off.
 * Every one counts as its caller's presence.
 */
async function screenshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const shot = await takeScreenshot(originalSearch(req), screenCallerFrom(req))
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
    POST: async (req, res) => {
      localOnly(req)
      requireScreenMode("view")
      await whenScreenCallMayGo(screenAdmission(), "view")
      return forwardToCore(req, res, "/v1/screen/permissions")
    },
  },
  "/screenshot": {
    GET: screenshot,
  },
  "/wake": {
    POST: async (req, res) => {
      const body = await readJsonBody<unknown>(req)
      const display = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { display?: unknown }).display : null
      if (display !== undefined && typeof display !== "string") throw new ScreenRefusal(400, "INVALID_REQUEST", "The body must be a JSON object whose display, if given, is a string")
      await wakeScreenDisplay(display, screenCallerFrom(req))
      res.statusCode = 204
      res.end()
    },
  },
  "/input": {
    POST: async (req, res) => {
      await sendScreenInput(parseScreenInput(await readJsonBody(req)), screenCallerFrom(req))
      res.statusCode = 204
      res.end()
    },
  },
  "/clipboard": {
    GET: async (req, res) => sendJson(res, 200, { text: await readScreenClipboard(screenCallerFrom(req)) }),
    PUT: async (req, res) => {
      const body = await readJsonBody<{ text?: unknown } | null>(req, { maxBytes: MAX_REQUEST_BODY_BYTES })
      const text = body?.text
      if (typeof text !== "string") throw new ScreenRefusal(400, "INVALID_REQUEST", "text must be a string")
      if (Buffer.byteLength(text) > MAX_CLIPBOARD_TEXT_BYTES) throw new ScreenRefusal(400, "INVALID_REQUEST", "Clipboard text is limited to 1 MiB")
      await writeScreenClipboard(text, screenCallerFrom(req))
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
    if (!mayActHostWide(req)) return sendJson(res, 403, { error: "Screen control needs this computer's administrator", code: ErrorCodes.FORBIDDEN })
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
