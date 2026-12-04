import { act, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ConnectionsView } from "../ConnectionsView"
import { ConnectToolsCard } from "../ConnectToolsCard"
import { ConnectionsChip } from "../composer/ConnectionsChip"
import { connection, connectionsServer, json, resetConnections, type ConnectionsServer } from "./connectionsUi"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const HELLO = "/hub/box/api/hello"
const CONNECTIONS = "/hub/box/api/connections"
const OLDER = { app: "cogpit", version: "3.10.0", hubApi: 1, sessionApi: 2 }

let server: ConnectionsServer

beforeEach(() => {
  server = connectionsServer()
  // A machine reached through the hub.
  window.history.replaceState(null, "", "/d/box/")
})

afterEach(resetConnections)

/** Every request to the machine's connections, whatever the path below them. */
function connectionReads(): string[] {
  return [CONNECTIONS, `${CONNECTIONS}/admin`, `${CONNECTIONS}/session`].flatMap((path) => server.reads(path))
}

describe("a machine that predates Connections", () => {
  beforeEach(() => {
    server.on("GET", HELLO, () => json(OLDER))
  })

  it("says plainly that it must be updated, and is asked for no connections", async () => {
    render(<ConnectionsView onClose={vi.fn()} />)

    expect(await screen.findByText("This machine runs an older Cogpit")).toBeInTheDocument()
    expect(screen.getByText("Update Cogpit on it to manage its connections from here.")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(connectionReads()).toEqual([])
  })

  it("keeps the home card and the composer's chip away, without asking it anything", async () => {
    const { container } = render(
      <>
        <ConnectToolsCard onOpenConnections={vi.fn()} />
        <ConnectionsChip sessionId="s1" agentKind="claude" isNewSession={false} onOpenConnections={vi.fn()} />
      </>,
    )

    await waitFor(() => expect(server.reads(HELLO)).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container).toBeEmptyDOMElement()
    expect(connectionReads()).toEqual([])
  })

  it("is asked again now and then while its view stays open, since it may be updated", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server.mine = [connection("clickup", "ClickUp")]
    render(<ConnectionsView onClose={vi.fn()} />)
    expect(await screen.findByText("This machine runs an older Cogpit")).toBeInTheDocument()

    server.on("GET", HELLO, () => json({ ...OLDER, version: "3.11.0", connectionsApi: 1 }))
    await act(() => vi.advanceTimersByTimeAsync(61_000))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(screen.queryByText("This machine runs an older Cogpit")).not.toBeInTheDocument()
  })
})

describe("a machine that could not say", () => {
  it("is asked nothing else, and asked again soon while its view stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server.on("GET", HELLO, () => json({ error: "Device unreachable" }, 502))
    server.mine = [connection("clickup", "ClickUp")]
    render(<ConnectionsView onClose={vi.fn()} />)
    await waitFor(() => expect(server.reads(HELLO)).toHaveLength(1))
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(connectionReads()).toEqual([])
    expect(screen.queryByText("This machine runs an older Cogpit")).not.toBeInTheDocument()

    server.on("GET", HELLO, () => json({ ...OLDER, connectionsApi: 1 }))
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("counts one that stalls in the middle of its answer as one that could not say, and asks it again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // Its headers arrive; its body never does.
    server.on("GET", HELLO, () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "Content-Type": "application/json" } }))
    server.mine = [connection("clickup", "ClickUp")]
    render(<ConnectionsView onClose={vi.fn()} />)
    await waitFor(() => expect(server.reads(HELLO)).toHaveLength(1))

    server.on("GET", HELLO, () => json({ ...OLDER, connectionsApi: 1 }))
    await act(() => vi.advanceTimersByTimeAsync(10_000 + 5_000))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(server.reads(HELLO)).toHaveLength(2)
  })

  it("is not taken for one that serves Connections once it answers that it is older", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server.on("GET", HELLO, () => json({ error: "Device unreachable" }, 502))
    render(<ConnectionsView onClose={vi.fn()} />)
    await waitFor(() => expect(server.reads(HELLO)).toHaveLength(1))

    server.on("GET", HELLO, () => json(OLDER))
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(await screen.findByText("This machine runs an older Cogpit")).toBeInTheDocument()
    expect(connectionReads()).toEqual([])
  })
})

describe("the machines that serve Connections", () => {
  it("are asked for them once their hello says so", async () => {
    server.on("GET", HELLO, () => json({ ...OLDER, connectionsApi: 1 }))
    render(<ConnectionsView onClose={vi.fn()} />)

    await waitFor(() => expect(server.reads(CONNECTIONS)).not.toEqual([]))
    expect(screen.queryByText("This machine runs an older Cogpit")).not.toBeInTheDocument()
  })

  it("include this browser's own server, which is not asked first", async () => {
    window.history.replaceState(null, "", "/")
    render(<ConnectionsView onClose={vi.fn()} />)

    await waitFor(() => expect(server.reads("/api/connections")).not.toEqual([]))
    expect(server.reads("/api/hello")).toEqual([])
  })
})
