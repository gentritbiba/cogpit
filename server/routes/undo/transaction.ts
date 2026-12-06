import { HttpBodyError, readJsonBody, sendJson, type UseFn } from "../../http"
import { dirs, mkdir, readFile, unlink } from "../../helpers"
import { writeOwnerOnlyJson, writeOwnerOnlyText } from "../../atomicJsonFile"
import { rewindClaudeFiles } from "../../sdk-session"
import {
  canonicalPath,
  commitFileOperations,
  prepareFileOperations,
  rollbackFileOperations,
  UndoOperationError,
} from "./fileOperations"
import { enqueueUndoMutation } from "./mutationQueue"
import { resolveUndoSessionPath, resolveUndoStatePath } from "./paths"
import { isCompressedTranscript, readTranscriptText, TranscriptTooLargeError, uncompressedTranscriptName } from "../../agents/transcriptFile"
import type { UndoSessionMutation } from "../../../shared/contracts/undo"

const MAX_TRANSACTION_BODY_BYTES = 64 * 1024 * 1024

interface TransactionCheckpoint {
  sessionId: string
  userMessageId: string
  cwd: string
}

interface UndoTransactionRequest {
  operations: unknown
  session: {
    dirName: string
    fileName: string
    mutation: UndoSessionMutation
  }
  state: Record<string, unknown> & { sessionId: string }
  checkpoint?: TransactionCheckpoint
}

interface FileSnapshot {
  content: string
  existed: boolean
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && (
    (error as NodeJS.ErrnoException).code === "ENOENT"
    || error.message.includes("ENOENT")
  )
}

async function readSnapshot(
  filePath: string,
  read: (filePath: string) => Promise<string> = (path) => readFile(path, "utf-8"),
): Promise<FileSnapshot> {
  try {
    return { content: await read(filePath), existed: true }
  } catch (error) {
    if (isMissingPathError(error)) return { content: "", existed: false }
    throw error
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error) {
    if (!isMissingPathError(error)) throw error
  }
}

async function restoreSnapshot(filePath: string, snapshot: FileSnapshot): Promise<void> {
  if (snapshot.existed) await writeOwnerOnlyText(filePath, snapshot.content)
  else await removeIfPresent(filePath)
}

/** The transcript as it stands: its plain file, else the compressed one beside it; null when neither exists. */
async function currentSessionContent(snapshot: FileSnapshot, compressedPath: string | null): Promise<string | null> {
  if (snapshot.existed) return snapshot.content
  if (!compressedPath) return null
  try {
    return await readTranscriptText(compressedPath)
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function parseSessionMutation(value: unknown): UndoSessionMutation {
  if (!value || typeof value !== "object") {
    throw new UndoOperationError(400, "Valid session mutation is required")
  }
  const mutation = value as Partial<UndoSessionMutation>
  if (!isNonNegativeInteger(mutation.expectedLineCount)) {
    throw new UndoOperationError(400, "Valid expected session line count is required")
  }
  if (mutation.type === "truncate" && isNonNegativeInteger(mutation.keepLines)) {
    return mutation as UndoSessionMutation
  }
  if (
    mutation.type === "append"
    && Array.isArray(mutation.lines)
    && mutation.lines.every((line) => typeof line === "string")
  ) {
    return mutation as UndoSessionMutation
  }
  if (
    mutation.type === "splice"
    && isNonNegativeInteger(mutation.keepLines)
    && Array.isArray(mutation.lines)
    && mutation.lines.every((line) => typeof line === "string")
  ) {
    return mutation as UndoSessionMutation
  }
  throw new UndoOperationError(400, "Invalid session mutation")
}

function parseTransaction(value: unknown): UndoTransactionRequest {
  if (!value || typeof value !== "object") throw new UndoOperationError(400, "Invalid transaction")
  const request = value as Partial<UndoTransactionRequest>
  if (
    !request.session
    || typeof request.session.dirName !== "string"
    || typeof request.session.fileName !== "string"
  ) {
    throw new UndoOperationError(400, "Valid session target is required")
  }
  request.session.mutation = parseSessionMutation(request.session.mutation)
  if (!request.state || typeof request.state !== "object" || typeof request.state.sessionId !== "string") {
    throw new UndoOperationError(400, "Valid undo state is required")
  }
  if (request.checkpoint && (
    typeof request.checkpoint.sessionId !== "string"
    || typeof request.checkpoint.userMessageId !== "string"
    || typeof request.checkpoint.cwd !== "string"
    || request.checkpoint.sessionId !== request.state.sessionId
  )) {
    throw new UndoOperationError(400, "Invalid checkpoint request")
  }
  return request as UndoTransactionRequest
}

function applySessionMutation(content: string, mutation: UndoSessionMutation): string {
  const currentLines = content.split("\n").filter(Boolean)
  if (currentLines.length !== mutation.expectedLineCount) {
    throw new UndoOperationError(409, "Session changed while preparing undo; reload and retry")
  }
  if (mutation.type !== "append" && mutation.keepLines > currentLines.length) {
    throw new UndoOperationError(409, "Session mutation is beyond the current transcript")
  }
  const nextLines = mutation.type === "truncate"
    ? currentLines.slice(0, mutation.keepLines)
    : mutation.type === "append"
      ? [...currentLines, ...mutation.lines]
      : [...currentLines.slice(0, mutation.keepLines), ...mutation.lines]
  return nextLines.length > 0 ? `${nextLines.join("\n")}\n` : ""
}

async function executeTransaction(request: UndoTransactionRequest): Promise<number> {
  const resolvedPath = await resolveUndoSessionPath(request.session.dirName, request.session.fileName)
  const statePath = resolveUndoStatePath(request.state.sessionId)
  if (!resolvedPath || !statePath) throw new UndoOperationError(403, "Access denied")
  // A compressed transcript is rewritten as the plain file beside it, which
  // the CLI reads in preference to the compressed one.
  const compressedPath = isCompressedTranscript(resolvedPath) ? resolvedPath : null
  const sessionPath = compressedPath ? uncompressedTranscriptName(compressedPath) : resolvedPath

  const batch = await prepareFileOperations(request.operations, {
    allowEmpty: true,
    // Compared with the operation targets, which are canonical too.
    managedPaths: new Set(await Promise.all([resolvedPath, sessionPath, statePath].map(canonicalPath))),
  })

  // Measured before the preflight: resuming a cold session appends bookkeeping
  // records, which would otherwise read as the transcript having moved on. The
  // write below replaces the file, so those records are dropped with it.
  // Read through the capped reader: a transcript too large to hold is refused, not read.
  const sessionSnapshot = await readSnapshot(sessionPath, readTranscriptText)
  const currentContent = await currentSessionContent(sessionSnapshot, compressedPath)
  if (currentContent === null) throw new UndoOperationError(409, "Session file no longer exists")
  const nextSessionContent = applySessionMutation(currentContent, request.session.mutation)
  const stateSnapshot = await readSnapshot(statePath)

  let useCheckpoint = false
  if (request.checkpoint) {
    const preflight = await rewindClaudeFiles(
      request.checkpoint.sessionId,
      request.checkpoint.userMessageId,
      request.checkpoint.cwd,
      true,
    )
    useCheckpoint = preflight.canRewind === true
  }
  await mkdir(dirs.UNDO_DIR, { recursive: true })

  try {
    // Files first, in both arms. A cold session is rewound by resuming its
    // transcript, and the checkpoint is only found while the target message is
    // still in the file, so the rewind has to precede the cut.
    if (useCheckpoint && request.checkpoint) {
      const result = await rewindClaudeFiles(
        request.checkpoint.sessionId,
        request.checkpoint.userMessageId,
        request.checkpoint.cwd,
      )
      if (result.canRewind !== true) throw new Error("Claude checkpoint rewind was not applied")
    } else {
      await commitFileOperations(batch)
    }
    await writeOwnerOnlyText(sessionPath, nextSessionContent)
    await writeOwnerOnlyJson(statePath, request.state)
    if (compressedPath) await removeIfPresent(compressedPath)
    return useCheckpoint ? 0 : batch.operationCount
  } catch (error) {
    // Everything rolls back, including the batch a checkpoint never committed:
    // a native rewind can change part of the project before failing, and the
    // batch's captured originals are what restore those paths.
    const rollbackErrors: string[] = []
    for (const [filePath, snapshot] of [
      [sessionPath, sessionSnapshot],
      [statePath, stateSnapshot],
    ] as const) {
      try {
        await restoreSnapshot(filePath, snapshot)
      } catch (rollbackError) {
        rollbackErrors.push(`${filePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
      }
    }
    rollbackErrors.push(...await rollbackFileOperations(batch))
    const suffix = rollbackErrors.length > 0
      ? `; rollback incomplete: ${rollbackErrors.join("; ")}`
      : ""
    throw new UndoOperationError(409, `${error instanceof Error ? error.message : String(error)}${suffix}`)
  }
}

export function registerUndoTransactionRoute(use: UseFn): void {
  use("/api/undo/transaction", async (req, res, next) => {
    if (req.method !== "POST") return next()
    try {
      let body: unknown
      try {
        body = await readJsonBody(req, { maxBytes: MAX_TRANSACTION_BODY_BYTES })
      } catch (error) {
        throw error instanceof HttpBodyError
          ? new UndoOperationError(error.statusCode, error.message)
          : error
      }
      const request = parseTransaction(body)
      const applied = await enqueueUndoMutation(() => executeTransaction(request))
      sendJson(res, 200, { success: true, applied })
    } catch (error) {
      const status = error instanceof UndoOperationError ? error.status
        : error instanceof TranscriptTooLargeError ? 413
          : 500
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
  })
}
