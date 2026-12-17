import { arch, release } from "node:os"
import { MAX_FEEDBACK_BYTES, parseFeedback } from "../../packages/telemetry-ingest/src/feedbackContract"
import { isFeedbackChoice } from "../../shared/contracts/telemetry"
import { isRecord } from "../../shared/objects"
import { sendJson, withJsonBody, type UseFn } from "../http"
import { recordTelemetry, usageDataEnabled } from "../telemetry"
import { osName } from "../telemetry/context"
import { getAppVersion } from "./hello"

const endpoint = "https://telemetry.cogpit.dev/v1/feedback"

function systemLabel() {
  const version = release().match(/^\d+(?:\.\d+)?/)?.[0]
  return version ? `Cogpit ${getAppVersion()} · ${osName()} ${version} ${arch()}` : undefined
}

export function registerFeedbackRoutes(use: UseFn) {
  use("/api/feedback/choice", (req, res, next) => {
    if (req.method !== "POST" || !/^\/?$/.test(req.url ?? "")) return next()
    withJsonBody(req, res, body => {
      if (!isRecord(body) || Object.keys(body).length !== 1 || !isFeedbackChoice(body.choice)) {
        return sendJson(res, 400, { error: "Invalid choice" })
      }
      const recorded = usageDataEnabled()
      if (recorded) recordTelemetry("feedback.choice", { choice: body.choice })
      sendJson(res, 200, { recorded })
    }, { maxBytes: 128 })
  })

  use("/api/feedback", (req, res, next) => {
    if (!/^\/?$/.test(req.url ?? "")) return next()
    if (req.method === "GET") {
      res.setHeader("Cache-Control", "no-store")
      return sendJson(res, 200, { system: systemLabel(), windows: process.platform === "win32", usageData: usageDataEnabled() })
    }
    if (req.method !== "POST") return next()
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") return sendJson(res, 415, { error: "Use JSON" })
    withJsonBody(req, res, async body => {
      const message = parseFeedback(body)
      if (!message || (message.system && message.system !== systemLabel())) {
        return sendJson(res, 400, { error: "Check the message and email" })
      }
      try {
        const response = await fetch(endpoint, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(10000),
        })
        if (response.status === 201) return sendJson(res, 201, { sent: true })
        if (response.status === 429) return sendJson(res, 429, { error: "Try again later" })
      } catch {
        // A timeout may follow a successful write. Never retry a private message automatically.
      }
      sendJson(res, 502, { error: "Delivery unconfirmed" })
    }, { maxBytes: MAX_FEEDBACK_BYTES })
  })
}
