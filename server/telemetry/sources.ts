import { stat } from "node:fs/promises"
import { parseSession } from "../../shared/session/parser"
import { sharedAgentCheck } from "../agents/agentCheck"
import { allRuntimes } from "../agents/runtimes"
import { readTranscriptText, TranscriptTooLargeError } from "../agents/transcriptFile"
import { readTranscriptModel } from "../sessionMetadata"
import { findJsonlPath } from "../sessionPaths"
import type { TelemetryEvents } from "./events"
import type { ReadSessionTurns } from "./turns"

/** Where usage data reads sessions and agents from; kept apart so the telemetry module stays a leaf. */
export const readSessionTurns: ReadSessionTurns = async (sessionId, knownMtimeMs) => {
  const filePath = await findJsonlPath(sessionId)
  if (!filePath) return null
  const info = await stat(filePath).catch(() => null)
  if (!info || info.mtimeMs === knownMtimeMs) return null
  let text: string
  try {
    text = await readTranscriptText(filePath)
  } catch (error) {
    // Left unreported, so it does not stop the sessions after it.
    if (error instanceof TranscriptTooLargeError) return null
    throw error
  }
  const parsed = parseSession(text, { skipStats: true })
  return {
    agent: parsed.agentKind ?? "unknown",
    mtimeMs: info.mtimeMs,
    running: allRuntimes().some((runtime) => runtime.activity(sessionId).running),
    turns: parsed.turns,
  }
}

/** The model a session's transcript says it last ran on. */
export async function readSessionModel(sessionId: string): Promise<string | null> {
  const filePath = await findJsonlPath(sessionId)
  return filePath ? readTranscriptModel(filePath) : null
}

export async function readAgentStatus(): Promise<TelemetryEvents["agent.status"][]> {
  return (await sharedAgentCheck()).map((check) => {
    const version = check.version?.match(/\d+(?:\.\d+){1,2}/)?.[0]
    return {
      agent: check.kind,
      installed: check.binary !== null,
      signedIn: check.signedIn,
      ...(version ? { version } : {}),
    }
  })
}
