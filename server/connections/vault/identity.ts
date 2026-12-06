import { asRecord, isRecord } from "../../../shared/objects"
import { parseJson } from "./http"
import type { UpstreamResult } from "./types"

/** Whose account a sign-in turned out to be, for its owner to recognize. */

const MAX_LABEL = 200
const MAX_DEPTH = 4
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/
const EMAIL_KEYS = ["email", "emailAddress", "email_address"]
const NAME_KEYS = ["username", "handle", "display_name", "displayName", "real_name", "name"]

/** One short line of text, or null when there is none. */
export function accountLabel(value: unknown): string | null {
  if (typeof value !== "string") return null
  const label = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, MAX_LABEL)
  return label === "" ? null : label
}

/** The claims of an id token that came straight from the token endpoint, so its signature adds nothing. Null when it is not for this client. */
export function idTokenClaims(
  token: string | null,
  expected: { clientId: string; issuers: readonly string[]; now: number },
): Record<string, unknown> | null {
  const payload = token?.split(".")[1]
  const claims = payload === undefined ? null : asRecord(parseJson(Buffer.from(payload, "base64url").toString("utf-8")))
  if (!claims || typeof claims.iss !== "string" || !expected.issuers.includes(claims.iss)) return null
  const audience: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audience.includes(expected.clientId)) return null
  if (audience.length > 1 && claims.azp !== expected.clientId) return null
  const expired = typeof claims.exp === "number" && claims.exp * 1000 < expected.now - 5 * 60_000
  return expired ? null : claims
}

export function emailClaim(claims: Record<string, unknown> | null): string | null {
  return claims && claims.email_verified !== false ? accountLabel(claims.email) : null
}

/** The first of `keys` with text in it, nearest the top. */
function findText(value: unknown, keys: readonly string[]): string | null {
  let level: unknown[] = [value]
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const records = level.flatMap((entry) => (Array.isArray(entry) ? entry : [entry])).filter(isRecord)
    for (const record of records) {
      for (const key of keys) {
        const label = accountLabel(record[key])
        if (label) return label
      }
    }
    level = records.flatMap((record) => Object.values(record))
  }
  return null
}

/** Best effort: an email address in what an identify tool answered, else a name. */
export function identifiedAccount(result: UpstreamResult): string | null {
  if (result.isError) return null
  const texts = result.content.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : []))
  const documents = [result.structuredContent, ...texts.map(parseJson)]
  for (const keys of [EMAIL_KEYS, NAME_KEYS]) {
    for (const document of documents) {
      const label = findText(document, keys)
      if (label) return label
    }
    const written = keys === EMAIL_KEYS ? EMAIL.exec(texts.join("\n")) : null
    if (written) return written[0]
  }
  return null
}
