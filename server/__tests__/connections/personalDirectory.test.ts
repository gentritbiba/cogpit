// @vitest-environment node
import type { IncomingMessage } from "node:http"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AGENT_KINDS } from "../../../shared/session/agent-descriptors"
import { PERSONAL_CONNECTIONS } from "../../connections/personalDirectory"
import { createSessionToken, revokeAllSessions } from "../../security"
import { markShareGuestRequest } from "../../share/requestGuest"

const agent = vi.hoisted(() => ({ held: null as string | null, working: null as string | null }))
vi.mock("../../agents/runtimes", async (importOriginal) => {
  const { AGENT_KINDS: kinds } = await import("../../../shared/session/agent-descriptors")
  const runtimes = kinds.map((kind) => ({
    kind,
    activity: () => ({ live: false, running: false, agentsRunning: agent.working === kind }),
  }))
  return {
    ...await importOriginal<typeof import("../../agents/runtimes")>(),
    allRuntimes: () => runtimes,
    runtimeForSession: () => runtimes.find(({ kind }) => kind === agent.held) ?? null,
  }
})

function request(fields: { address?: string; host?: string; headers?: Record<string, string> } = {}): IncomingMessage {
  return {
    socket: { remoteAddress: fields.address ?? "127.0.0.1" },
    headers: { host: fields.host ?? "127.0.0.1:19384", ...fields.headers },
  } as unknown as IncomingMessage
}

afterEach(async () => {
  agent.held = null
  agent.working = null
  await revokeAllSessions()
})

describe("personal Cogpit's connections directory", () => {
  it("knows one person, the owner, who manages everything and is never locked out", () => {
    const owner = PERSONAL_CONNECTIONS.person("owner")
    expect(owner).toEqual({ userId: "owner", username: "owner", role: "owner" })
    expect(PERSONAL_CONNECTIONS.person("u_alice")).toBeNull()
    expect(PERSONAL_CONNECTIONS.people()).toEqual([owner])
    expect(PERSONAL_CONNECTIONS.nameOf("owner")).toBe("the owner")
    expect(PERSONAL_CONNECTIONS.administers(owner!)).toBe(true)
    expect(PERSONAL_CONNECTIONS.lockedOut()).toBe(false)
    expect(PERSONAL_CONNECTIONS.shared).toBe(false)
  })

  it("keeps its store under Cogpit's data directory, never at the cost of starting, and takes sign-ins back where the browser reached it", () => {
    expect(PERSONAL_CONNECTIONS.storage.dir("/data")).toBe(join("/data", "connections"))
    expect(PERSONAL_CONNECTIONS.storage.required).toBe(false)
    expect(PERSONAL_CONNECTIONS.callback).toEqual({ path: "/api/connections/callback", fromBrowser: true })
  })

  it("acts for the owner on every request but a share guest's", () => {
    const guest = request()
    markShareGuestRequest(guest, "session-1")
    expect(PERSONAL_CONNECTIONS.caller(request({ address: "203.0.113.9", host: "cogpit.example" }))?.userId).toBe("owner")
    expect(PERSONAL_CONNECTIONS.caller(guest)).toBeNull()
  })

  it("counts a browser as the owner's on this computer, or with a sign-in, and no other", () => {
    expect(PERSONAL_CONNECTIONS.signedIn(request())?.userId).toBe("owner")
    expect(PERSONAL_CONNECTIONS.signedIn(request({ headers: { "x-forwarded-for": "203.0.113.9" } }))).toBeNull()
    expect(PERSONAL_CONNECTIONS.signedIn(request({ address: "203.0.113.9", host: "cogpit.example" }))).toBeNull()
    const token = createSessionToken("203.0.113.9")
    expect(PERSONAL_CONNECTIONS.signedIn(request({ address: "203.0.113.9", host: "cogpit.example", headers: { authorization: `Bearer ${token}` } }))?.userId).toBe("owner")
  })

  it("gives every session to the owner, with the agent that holds it or still works on it", async () => {
    const [held, working] = AGENT_KINDS
    expect(PERSONAL_CONNECTIONS.session("session-1")).toEqual({ ownerId: "owner", agent: null })
    agent.working = working
    expect(PERSONAL_CONNECTIONS.session("session-1")).toEqual({ ownerId: "owner", agent: working })
    agent.held = held
    expect(PERSONAL_CONNECTIONS.session("session-1")).toEqual({ ownerId: "owner", agent: held })
    expect(await PERSONAL_CONNECTIONS.viewers("session-1")).toEqual([])
    expect(PERSONAL_CONNECTIONS.knownViewers("session-1")).toEqual([])
    expect(await PERSONAL_CONNECTIONS.mayWrite(PERSONAL_CONNECTIONS.person("owner")!, "session-1")).toBe(true)
  })
})
