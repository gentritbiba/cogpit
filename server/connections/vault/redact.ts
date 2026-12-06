import { isRecord } from "../../../shared/objects"

/**
 * Takes a login back out of what a service answered, should it repeat it: what
 * an agent reads stays in the transcript. Works on parsed JSON, so no way of
 * escaping the text gets past it.
 */

const HIDDEN = "[hidden]"
/** Deeper than any answer worth reading, and than a recursion can follow. */
const MAX_DEPTH = 500

/** A shorter key would also be in ordinary text, so none is accepted. */
export const MIN_SECRET_LENGTH = 6

export function withoutSecrets(value: unknown, secrets: Iterable<string>): unknown {
  // Longest first: a secret that contains another goes as a whole.
  const hidden = [...secrets].filter(({ length }) => length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)
  return hidden.length === 0 ? value : without(value, hidden, 0)
}

function without(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (typeof value === "string") return secrets.reduce((text, secret) => text.replaceAll(secret, HIDDEN), value)
  if (typeof value === "number") return secrets.includes(String(value)) ? HIDDEN : value
  if (typeof value !== "object" || value === null) return value
  if (depth >= MAX_DEPTH) return HIDDEN
  if (Array.isArray(value)) return value.map((entry) => without(entry, secrets, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    without(key, secrets, depth),
    without(entry, secrets, depth + 1),
  ]))
}

/** A JSON-RPC message without them; what makes it a message stays. */
export function messageWithoutSecrets(message: unknown, secrets: Iterable<string>): unknown {
  if (!isRecord(message)) return message
  const { jsonrpc, id, method, ...carried } = message
  return { ...withoutSecrets(carried, secrets) as Record<string, unknown>, jsonrpc, ...(id !== undefined && { id }), ...(method !== undefined && { method }) }
}
