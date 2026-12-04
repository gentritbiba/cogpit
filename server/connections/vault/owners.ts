import type { CredentialOwner } from "./types"

export function sameOwner(a: CredentialOwner, b: CredentialOwner): boolean {
  return a.type === "user" ? b.type === "user" && a.userId === b.userId : b.type === "team"
}
