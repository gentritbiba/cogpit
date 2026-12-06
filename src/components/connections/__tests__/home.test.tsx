import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setMe } from "@/lib/capabilities"
import { NO_CAPABILITIES, type MeResponse } from "../../../../shared/contracts/identity"
import { ConnectToolsCard } from "../ConnectToolsCard"
import type { NewConnector } from "../../../../shared/contracts/connections"
import { connection, connectionsServer, connector, json, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const MINE = "/api/connections"

let server: ConnectionsServer

/** Someone signed in to a server with accounts, who does not manage its connections. */
function signInAs(id: string, displayName: string): void {
  const me: MeResponse = {
    authenticated: true,
    edition: "team",
    user: { id, username: id, displayName },
    capabilities: NO_CAPABILITIES,
  }
  setMe(me)
}

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
  server = connectionsServer()
})

afterEach(() => {
  localStorage.clear()
  resetConnections()
})

function renderCard() {
  const onOpenConnections = vi.fn()
  const view = render(<ConnectToolsCard onOpenConnections={onOpenConnections} />)
  return { user: userEvent.setup(), onOpenConnections, ...view }
}

function card() {
  return screen.findByRole("region", { name: "Connect the tools you use" })
}

/** Once the connections were read, and what came of it is on screen. */
async function settled() {
  await waitFor(() => expect(server.reads(MINE)).not.toEqual([]))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe("the tools to connect, on the home", () => {
  // Offers only what was added, as a server whose connections are shared does.
  beforeEach(() => {
    server.shared = true
  })

  it("lists what waits for the person first, then what is ready", async () => {
    server.mine = [
      connection("gmail", "Gmail", { status: status("connected", { account: "alice@example.com" }) }),
      connection("analytics", "Analytics", { kind: "shared", status: status("connected", { account: "team@example.com" }) }),
      connection("keys", "Keyword Tool", { kind: "shared" }),
      connection("clickup", "ClickUp"),
      connection("notion", "Notion", { ready: false }),
      connection("slack", "Slack", { status: status("expired", { problem: "Slack signed you out." }) }),
    ]
    renderCard()

    const region = within(await card())
    expect(region.getByText("Cogpit can then work with them for you. You only do this once.")).toBeInTheDocument()
    expect(region.getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual(["ClickUp", "Slack", "Gmail", "Analytics"])
    const row = (name: string) => within(region.getByRole("listitem", { name }))
    expect(row("ClickUp").getByText("About ClickUp")).toBeInTheDocument()
    expect(row("ClickUp").getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(row("Slack").getByText("Slack signed you out.")).toBeInTheDocument()
    expect(row("Slack").getByRole("button", { name: "Sign in again to Slack" })).toBeInTheDocument()
    expect(row("Gmail").getByText("Connected as alice@example.com")).toBeInTheDocument()
    expect(row("Gmail").queryByRole("button")).not.toBeInTheDocument()
    expect(row("Analytics").getByText("Ready · shared by your team")).toBeInTheDocument()
    expect(row("Analytics").queryByRole("button")).not.toBeInTheDocument()
  })

  it("stays short, and opens Connections for the rest", async () => {
    server.mine = Array.from({ length: 8 }, (_, n) => connection(`tool-${n}`, `Tool ${n}`))
    const { user, onOpenConnections } = renderCard()

    const region = within(await card())
    expect(region.getAllByRole("listitem")).toHaveLength(5)
    await user.click(region.getByRole("button", { name: "and 3 more" }))
    await user.click(region.getByRole("button", { name: "All connections" }))
    expect(onOpenConnections).toHaveBeenCalledTimes(2)
  })

  it("starts the sign-in, waits for it, and goes once it was the last one", async () => {
    server.mine = [connection("clickup", "ClickUp")]
    server.on("POST", `${MINE}/clickup/sign-in`, () => json({ url: "https://app.clickup.example.com/oauth", expiresAt: 0 }))
    const open = vi.fn(() => ({ opener: window }))
    vi.stubGlobal("open", open)
    const { user } = renderCard()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(open).toHaveBeenCalledExactlyOnceWith("https://app.clickup.example.com/oauth", "_blank")

    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { connectedAt: 9 }) })]
    act(() => void window.dispatchEvent(new Event("focus")))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("ClickUp connected"))
    await waitFor(() => expect(screen.queryByRole("region")).not.toBeInTheDocument())
  })

  it("says why a sign-in could not start", async () => {
    server.mine = [connection("clickup", "ClickUp")]
    server.on("POST", `${MINE}/clickup/sign-in`, () => json({ error: "This server has no public address yet." }, 409))
    const { user } = renderCard()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    expect(await screen.findByText("This server has no public address yet.")).toBeInTheDocument()
  })

  it.each([
    ["there is nothing to connect", []],
    ["every account is connected", [connection("gmail", "Gmail", { status: status("connected") }), connection("analytics", "Analytics", { kind: "shared", status: status("connected") })]],
    ["only an admin can do what is left", [connection("notion", "Notion", { ready: false }), connection("keys", "Keyword Tool", { kind: "shared" })]],
    ["nothing needs a sign-in", [connection("docs", "Docs", { auth: "none", status: status("connected") })]],
  ])("shows nothing when %s", async (_case, connections) => {
    server.mine = connections
    const { container } = renderCard()
    await settled()
    expect(container).toBeEmptyDOMElement()
  })

  it("leaves a shared sign-in to Connections, for whoever manages them too", async () => {
    server.mine = [connection("keys", "Keyword Tool", { kind: "shared" })]
    const { container } = renderCard()
    await settled()
    expect(container).toBeEmptyDOMElement()
  })

  it("shows nothing while it loads, or when it could not", async () => {
    server.on("GET", MINE, () => json({ error: "The server is busy" }, 503))
    const { container } = renderCard()
    expect(container).toBeEmptyDOMElement()
    await settled()
    expect(container).toBeEmptyDOMElement()
  })

  it("stays up, without an error, when only a later read failed", async () => {
    server.mine = [connection("clickup", "ClickUp")]
    renderCard()
    await card()
    server.on("GET", MINE, () => json({ error: "The server is busy" }, 503))
    act(() => void window.dispatchEvent(new Event("focus")))
    await waitFor(() => expect(server.reads(MINE)).toHaveLength(2))
    await settled()
    expect(await card()).toBeInTheDocument()
    expect(screen.queryByText("The server is busy")).not.toBeInTheDocument()
  })

  it("asks nothing before it knows who is asking, nor of a server with accounts nobody signed in to", () => {
    setMe(null)
    const { container, unmount } = renderCard()
    expect(container).toBeEmptyDOMElement()
    unmount()

    setMe({ authenticated: false, edition: "team", user: null, capabilities: NO_CAPABILITIES })
    expect(renderCard().container).toBeEmptyDOMElement()
    expect(server.reads(MINE)).toEqual([])
  })

  it("stays away for good for whoever said not now, and only them", async () => {
    signInAs("u_alice", "Alice")
    server.mine = [connection("clickup", "ClickUp")]
    const { user, unmount, container } = renderCard()
    await user.click(within(await card()).getByRole("button", { name: "Not now" }))
    expect(container).toBeEmptyDOMElement()
    unmount()

    const reads = server.reads(MINE).length
    const again = renderCard()
    expect(again.container).toBeEmptyDOMElement()
    expect(server.reads(MINE)).toHaveLength(reads)

    act(() => signInAs("u_bob", "Bob"))
    expect(await card()).toBeInTheDocument()
  })

  it("is for the owner of a personal server, who has no account", async () => {
    server.mine = [connection("clickup", "ClickUp")]
    const { user, container } = renderCard()
    await user.click(within(await card()).getByRole("button", { name: "Not now" }))
    expect(container).toBeEmptyDOMElement()

    act(() => signInAs("u_alice", "Alice"))
    expect(await card()).toBeInTheDocument()
  })
})

describe("the tools to connect, on a personal server's home", () => {
  const ADMIN = "/api/connections/admin"

  /** Adds what Connect asks for, as the server would, and starts its sign-in. */
  function acceptConnect(id: string) {
    server.on("POST", ADMIN, (body) => {
      const { name, presetId } = body as NewConnector
      server.admin = { ...server.admin, connectors: [...server.admin.connectors, connector(id, name, { presetId })] }
      server.mine = [...server.mine, connection(id, name, { presetId })]
      return json(server.admin.connectors.at(-1))
    })
    server.on("POST", `${MINE}/${id}/sign-in`, () => json({ url: `https://${id}.example.com/oauth`, expiresAt: 0 }))
  }

  it("offers common services before any are added", async () => {
    renderCard()

    const region = within(await card())
    expect(region.getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual(["Google Workspace", "Slack", "ClickUp"])
    expect(region.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(region.getByRole("button", { name: "All connections" })).toBeInTheDocument()
  })

  it("adds a service and starts its sign-in in one click", async () => {
    acceptConnect("clickup-1")
    const open = vi.fn(() => ({ opener: window }))
    vi.stubGlobal("open", open)
    const { user } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(open).toHaveBeenCalledExactlyOnceWith("https://clickup-1.example.com/oauth", "_blank")
    expect(server.sent("POST", ADMIN)).toEqual([
      { presetId: "clickup", name: "ClickUp", kind: "personal", audience: { everyone: true }, tools: { mode: "all" } },
    ])
    expect(within(await card()).getAllByRole("listitem", { name: "ClickUp" })).toHaveLength(1)
  })

  it("sets up Google's sign-in app first, then carries on to the sign-in", async () => {
    acceptConnect("google-1")
    server.on("PUT", "/api/connections/apps/google", () => {
      server.admin = { ...server.admin, apps: [{ id: "google", provider: "google", label: "Google", clientId: "client-1", hasSecret: true }] }
      return json({ ok: true })
    })
    vi.stubGlobal("open", vi.fn(() => ({ opener: window })))
    const { user } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Connect Google Workspace" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Set up Google sign-in" }))
    expect(dialog.getByText("External")).toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([])
    await user.type(dialog.getByLabelText("Client ID"), "client-1")
    await user.type(dialog.getByLabelText("Client secret"), "shh")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({ presetId: "google", kind: "personal", appId: "google" })])
    expect(server.sent("POST", `${MINE}/google-1/sign-in`)).toHaveLength(1)
  })

  it("connects Google through the sign-in service, asking for no client ID", async () => {
    server.admin = { ...server.admin, signInService: { url: "https://auth.cogpit.dev", defaultUrl: "https://auth.cogpit.dev" } }
    acceptConnect("google-1")
    vi.stubGlobal("open", vi.fn(() => ({ opener: window })))
    const { user } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Connect Google Workspace" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({ presetId: "google", kind: "personal", appId: null })])
    expect(server.sent("POST", `${MINE}/google-1/sign-in`)).toHaveLength(1)
  })

  it("adds nothing when the sign-in app setup is left", async () => {
    const { user } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Connect Slack" }))
    await user.click(within(await screen.findByRole("dialog", { name: "Set up Slack sign-in" })).getByRole("button", { name: "Cancel" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.sent("POST", ADMIN)).toEqual([])
  })

  it("says why a service could not be added", async () => {
    server.on("POST", ADMIN, () => json({ error: "There are too many connections. Remove one first." }, 409))
    const { user } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("There are too many connections. Remove one first.")).toBeInTheDocument()
  })

  it("leaves out what was added, and goes once nothing is left to connect", async () => {
    server.admin.connectors = [connector("google", "Google Workspace"), connector("slack", "Slack")]
    server.mine = [
      connection("google", "Google Workspace", { status: status("connected") }),
      connection("slack", "Slack", { status: status("connected") }),
      connection("clickup", "ClickUp", { status: status("connected") }),
    ]
    const { container } = renderCard()

    await settled()
    await waitFor(() => expect(server.reads("/api/connections/admin")).not.toEqual([]))
    await settled()
    expect(container).toBeEmptyDOMElement()
  })

  it("stays away once the person said not now", async () => {
    const { user, container } = renderCard()

    await user.click(within(await card()).getByRole("button", { name: "Not now" }))

    expect(container).toBeEmptyDOMElement()
  })

  it("never offers to add one to someone who does not manage connections", async () => {
    server.manage = false
    const { container } = renderCard()

    await settled()
    expect(container).toBeEmptyDOMElement()
    expect(server.reads("/api/connections/admin")).toEqual([])
  })
})
