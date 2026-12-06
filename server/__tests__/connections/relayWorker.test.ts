// @vitest-environment node
import { describe, expect, it } from "vitest"
import { AGENT_KINDS } from "../../../shared/session/agent-descriptors"
import { connectionsForAgent, relayConnections, type RelayedConnections } from "../../connections/launches"

/** The worker's side: it has no vault, and launches each agent with what the server sent for the start or send at hand. */

const KIND = AGENT_KINDS[0]
const given: RelayedConnections = { servers: [{ name: "tasks", url: "http://127.0.0.1:1/api/connections/mcp/tasks" }], bearer: "cgc_relayed", hostAccounts: false, hostServers: true, revision: "r1" }

describe("a worker's agent launches", () => {
  it("with what the server relayed for the start or send at hand, and nothing it did not", async () => {
    const withConnections = relayConnections()
    expect(withConnections(given, () => connectionsForAgent(KIND, null))).toMatchObject(given)
    expect(await withConnections(given, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return connectionsForAgent(KIND, "native-1")
    })).toMatchObject(given)
    expect(withConnections(null, () => connectionsForAgent(KIND, "native-1"))).toBeNull()
    expect(connectionsForAgent(KIND, "native-1")).toBeNull()
  })
})
