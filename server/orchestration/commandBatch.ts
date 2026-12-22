import { isDeepStrictEqual } from "node:util"
import { formatMessageBatch } from "../../shared/session/messageBatch"
import type { StoredCommand } from "./store"

/** Keeps a full queue of long reports from filling the agent's context in one prompt. */
const BATCH_CHARS = 200_000

/** What a send carries that is not a setting of its turn: the first message's stands for the batch. */
const PER_MESSAGE = new Set(["message", "images", "cwd", "filePath", "telemetryClient"])
/** Commands with a delivery of their own: they answer a question, belong to a run, or only inform. */
const ALONE = ["answerQuestion", "questionId", "trigger", "executionGrant", "notification", "onlyWhileRunning"]

const textOf = ({ payload }: StoredCommand) => typeof payload.message === "string" ? payload.message : ""

/** A slash command only works as the whole prompt. */
function batchable(command: StoredCommand): boolean {
  const text = textOf(command).trim()
  return command.receipt.intent !== "steer" && text !== "" && !text.startsWith("/") && !ALONE.some((key) => command.payload[key])
}

/**
 * The leading `waiting` commands that share `first`'s turn. A message joins
 * when it asks for no setting the turn does not already run with. One with
 * images starts the next batch, since its text names them by position.
 */
export function batchFollowers(first: StoredCommand, waiting: readonly StoredCommand[]): StoredCommand[] {
  if (!batchable(first)) return []
  const followers: StoredCommand[] = []
  let chars = textOf(first).length
  for (const command of waiting) {
    chars += textOf(command).length
    const joins = chars <= BATCH_CHARS
      && command.receipt.state === "queued"
      && command.scope === first.scope
      && command.receipt.intent === first.receipt.intent
      && command.receipt.bindingRevision === first.receipt.bindingRevision
      && batchable(command)
      && !(command.payload.images as unknown[] | undefined)?.length
      && Object.entries(command.payload).every(([key, value]) => PER_MESSAGE.has(key) || isDeepStrictEqual(value, first.payload[key]))
    if (!joins) break
    followers.push(command)
  }
  return followers
}

/** The batch as the one command that is delivered, under the first one's identity. */
export function batchedCommand(batch: readonly StoredCommand[]): StoredCommand {
  const first = batch[0]!
  return batch.length === 1 ? first : { ...first, payload: { ...first.payload, message: formatMessageBatch(batch.map(textOf)) } }
}
