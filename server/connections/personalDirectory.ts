import { join } from "node:path"
import { allRuntimes, runtimeForSession } from "../agents/runtimes"
import type { AgentKind } from "../../shared/session/agent-descriptors"
import { isTrustedDirectLocalRequest, validSessionToken } from "../security"
import { isShareGuestRequest } from "../share/requestGuest"
import type { ConnectionPerson, ConnectionsDirectory } from "./directory"

/**
 * Personal Cogpit's connections: one owner, who signs in with their own
 * accounts and manages everything. Every session is theirs; the only others
 * who can see one are the guests its share link lets in, whom the consent card
 * knows as `link`, and who never act for the owner.
 */

const OWNER: ConnectionPerson = Object.freeze({ userId: "owner", username: "owner", role: "owner" })

/** The agent that holds the session, or whose agents still work on it. */
function agentOf(sessionId: string): AgentKind | null {
  try {
    const held = runtimeForSession(sessionId)
    if (held) return held.kind
    return allRuntimes().find((runtime) => {
      const { running, agentsRunning } = runtime.activity(sessionId)
      return running || agentsRunning
    })?.kind ?? null
  } catch {
    // Two accounts' agents hold the same id: neither can be told apart.
    return null
  }
}

export const PERSONAL_CONNECTIONS: ConnectionsDirectory = {
  shared: false,
  // Without a public address, the desktop app's sign-ins come back to http://127.0.0.1:<port>.
  callback: { path: "/api/connections/callback", fromBrowser: true },
  // An unreadable store costs the owner their connections, never Cogpit itself.
  storage: { dir: (dataRoot) => join(dataRoot, "connections"), required: false },
  person: (userId) => (userId === OWNER.userId ? OWNER : null),
  people: () => [OWNER],
  nameOf: () => "the owner",
  // Core's sign-in let the request in, and the server acts for the owner itself.
  caller: (req) => (isShareGuestRequest(req) ? null : OWNER),
  signedIn: (req) => (isTrustedDirectLocalRequest(req) || validSessionToken(req) !== null ? OWNER : null),
  administers: () => true,
  lockedOut: () => false,
  session: (sessionId) => ({ ownerId: OWNER.userId, agent: agentOf(sessionId) }),
  viewers: async () => [],
  knownViewers: () => [],
  mayWrite: async () => true,
  recordEvent: () => {},
  recordCall: () => {},
}
