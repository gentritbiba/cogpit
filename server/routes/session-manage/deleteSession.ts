import { stat } from "node:fs/promises"
import { splitInstanceDirName } from "../../../shared/session/instances"
import { orchestrationStore } from "../../orchestration/storage"
import { agentKindForDirName } from "../../../shared/session/agent-descriptors"
import { storeForPath } from "../../agents"
import { runtimeFor } from "../../agents/runtimes"
import { forgetSessionConnections } from "../../connections/launches"
import { keepDeletedTranscript, reportSessionEvent, removeSessionAccess } from "../../edition"
import { authorizeTranscript } from "../../edition/transcript"
import { sendJson, type UseFn } from "../../http"
import { ErrorCodes, RouteError, sendError } from "../../lib/routeError"
import { forgetSessions } from "../../lib/sessionArchive"
import { forgetSessionOrigins } from "../../lib/sessionOrigins"
import { revokeShareTokensForSession } from "../../security"
import { listShares, removeShare } from "../../share/registry"
import { resolveSessionFilePath } from "../../sessionPaths"
import { handleJsonBody } from "./jsonBody"

const STOP_WAIT_MS = 10_000
const QUIET_MS = 300

/** The transcript's size and write time, which change while anything still writes to it. */
function writeMark(filePath: string): Promise<string> {
  return stat(filePath).then(({ size, mtimeMs }) => `${size}:${mtimeMs}`, () => "gone")
}

/**
 * Whether the stopped session goes quiet within the stop wait: its runtime
 * reports it is not running, and its transcript has not changed for a moment,
 * which also covers a writer the runtime stopped tracking as it signalled it.
 */
async function settles(isRunning: () => boolean, filePath: string): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS
  let mark: string | null = null
  let quietSince = 0
  while (Date.now() < deadline) {
    if (!isRunning()) {
      const now = await writeMark(filePath)
      if (now !== mark) {
        mark = now
        quietSince = Date.now()
      } else if (Date.now() - quietSince >= QUIET_MS) {
        return true
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

/** Matched on the file too: an agent whose transcripts are dated rollouts does not name the file after the session id. */
function sharedSessionIdsFor(sessionId: string, dirName: string, fileName: string): string[] {
  return listShares()
    .filter((share) => (
      share.sessionId === sessionId
      || (share.dirName === dirName && share.fileName === fileName)
    ))
    .map((share) => share.sessionId)
}

/** POST /api/delete-session — delete one transcript: a session's own, or a sub-agent's filed under it. */
export function registerDeleteSessionRoute(use: UseFn): void {
  use("/api/delete-session", (req, res, next) => {
    if (req.method !== "POST") return next()

    const fail = (error: unknown) => {
      sendError(res, new RouteError(
        400,
        ErrorCodes.INVALID_REQUEST,
        error instanceof Error ? error.message : "Failed to delete session",
      ))
    }

    handleJsonBody<unknown>(req, res, async (body) => {
      try {
        const parsed = body as Record<string, unknown>
        const dirName = parsed.dirName as string
        const fileName = parsed.fileName as string

        if (!dirName || !fileName) {
          sendError(res, new RouteError(400, ErrorCodes.INVALID_REQUEST, "dirName and fileName are required"))
          return
        }

        const transcript = await authorizeTranscript(req, res, { dirName, fileName }, "own")
        if (transcript === null) return
        const { filePath, transcriptSessionId } = transcript
        // Deleted elsewhere already: the caller's row is simply stale.
        if (filePath === null) {
          sendError(res, new RouteError(404, ErrorCodes.NOT_FOUND, "Transcript not found"))
          return
        }
        const agentKind = agentKindForDirName(dirName)
        const store = storeForPath(filePath)
        if (store?.kind !== agentKind) {
          sendError(res, new RouteError(403, ErrorCodes.FORBIDDEN, "Access denied"))
          return
        }

        const runtime = runtimeFor(agentKind, splitInstanceDirName(dirName).instanceId)
        // A sub-agent's transcript is no session of its own: the runtime and
        // the sidebar know it only by the id a URL carries for it.
        const sessionId = transcriptSessionId ?? runtime.descriptor.sessionFile.urlId(fileName)
        if (orchestrationStore().pending().some((command) => command.receipt.sessionId === sessionId && ["dispatching", "delivered"].includes(command.receipt.state))) throw new RouteError(409, ErrorCodes.CONFLICT, "Wait for active deliveries before deleting this session")
        const isRootTranscript = transcriptSessionId !== null
        const sidecars = store.transcriptSidecars?.(filePath) ?? []
        // Stopped first, so a copy the edition keeps holds everything the session wrote.
        await runtime.stop(sessionId)
        if (!await settles(() => runtime.activity(sessionId).running, filePath)) {
          throw new RouteError(409, ErrorCodes.CONFLICT, "The session is still running. Stop it, then delete it.")
        }
        const kept = await keepDeletedTranscript(req, { sessionId: transcript.sessionId, agent: agentKind, dirName, fileName, filePath, isRootTranscript, sidecars })
        try {
          await runtime.deleteSession(sessionId, filePath)
        } catch (error) {
          // A runtime can fail after removing the transcript: then the delete happened.
          if (await resolveSessionFilePath(dirName, fileName) !== null) {
            await kept?.discard()
            throw error
          }
        }
        orchestrationStore().forgetSession(sessionId)
        forgetSessions([sessionId]).catch(() => {})
        forgetSessionOrigins([sessionId]).catch(() => {})
        // Deleting a sub-agent's transcript leaves its session, its access and its connections in place.
        if (isRootTranscript) {
          forgetSessionConnections(transcript.sessionId)
          await removeSessionAccess(transcript.sessionId)
        }
        reportSessionEvent(
          req,
          "session.delete",
          { sessionId: transcript.sessionId, agent: agentKind, dirName },
          { fileName, ...(!isRootTranscript && { subagent: true }), ...kept?.event },
        )

        // A share left behind would hand its guest whatever session next
        // claims this id.
        for (const sharedId of sharedSessionIdsFor(sessionId, dirName, fileName)) {
          await removeShare(sharedId)
          revokeShareTokensForSession(sharedId)
        }

        sendJson(res, 200, { success: true })
      } catch (error) {
        fail(error)
      }
    }, fail)
  })
}
