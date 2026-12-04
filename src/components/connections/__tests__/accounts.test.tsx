import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EditionIdentity } from "@/edition/contract"
import { setActiveIdentity } from "@/lib/device"
import type { NewConnector } from "../../../../shared/contracts/connections"
import { ConnectionsView } from "../ConnectionsView"
import { CONNECTIONS_VIEW } from "../registration"
import { connection, connectionsServer, connector, json, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const SIGN_IN_URL = "https://app.clickup.example.com/oauth"

let server: ConnectionsServer
let open: ReturnType<typeof vi.fn>

/** A sign-in the service answers, in a tab the browser opened or blocked. */
function allowSignIn(page: object | null = { opener: window }) {
  open.mockReturnValue(page)
  server.on("POST", "/api/connections/clickup/sign-in", () => json({ url: SIGN_IN_URL, expiresAt: 0 }))
  return page
}

async function tile(name: string) {
  return within(await screen.findByRole("listitem", { name }))
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  toast.success.mockReset()
  toast.error.mockReset()
  server = connectionsServer()
  open = vi.fn()
  vi.stubGlobal("open", open)
})

afterEach(resetConnections)

function renderView() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  const onClose = vi.fn()
  const view = render(<ConnectionsView onClose={onClose} />)
  return { user, onClose, ...view }
}

describe("the connections of someone who does not manage them", () => {
  beforeEach(() => {
    server.manage = false
  })

  it("tells accounts of their own from the team's, and shows nothing of an admin's", async () => {
    server.mine = [
      connection("google", "Google Workspace", { status: status("connected", { account: "alice@example.com" }) }),
      connection("analytics", "Analytics", { kind: "shared", status: status("connected", { account: "team@example.com" }) }),
      connection("keys", "Keyword Tool", { kind: "shared" }),
    ]
    renderView()

    const own = within(await screen.findByRole("region", { name: "Your accounts" }))
    const shared = within(screen.getByRole("region", { name: "Shared with the team" }))
    expect(own.getByText("Connected as alice@example.com")).toBeInTheDocument()
    expect(own.getAllByRole("listitem")).toHaveLength(1)
    expect(shared.getByText("Connected as team@example.com")).toBeInTheDocument()
    expect(shared.getByText("Not connected yet. An admin signs in once for everyone.")).toBeInTheDocument()
    expect(shared.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByRole("tab")).not.toBeInTheDocument()
    expect(server.reads("/api/connections/admin")).toEqual([])
  })

  it("says an admin adds connections while there are none", async () => {
    renderView()

    expect(await screen.findByText("An admin adds connections here.")).toBeInTheDocument()
  })

  it("offers to try again when the connections could not load", async () => {
    server.on("GET", "/api/connections", () => json({ error: "The server is busy" }, 500))
    const { user } = renderView()

    expect(await screen.findByText("The server is busy")).toBeInTheDocument()
    server.on("GET", "/api/connections", () => json({ connections: [connection("clickup", "ClickUp")], manage: false }))
    await user.click(screen.getByRole("button", { name: "Retry" }))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("says plainly why there are none when the server has connections turned off", async () => {
    server.on("GET", "/api/connections", () => json({ error: "Connections could not start on this server." }, 503))
    const { user } = renderView()

    expect(await screen.findByText("Connections are not available")).toBeInTheDocument()
    expect(screen.getByText("Connections could not start on this server.")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    server.on("GET", "/api/connections", () => json({ connections: [connection("clickup", "ClickUp")], manage: false }))
    await user.click(screen.getByRole("button", { name: "Try again" }))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("waits for an admin where the setup is not finished", async () => {
    server.mine = [connection("slack", "Slack", { ready: false })]
    renderView()

    const slack = await tile("Slack")
    expect(slack.getByText("Waiting for an admin to finish setup")).toBeInTheDocument()
    expect(slack.queryByRole("button")).not.toBeInTheDocument()
  })

  it("asks for nothing where a connection needs no sign-in", async () => {
    server.mine = [connection("docs", "Docs", { auth: "none", status: status("connected") })]
    renderView()

    const docs = await tile("Docs")
    expect(docs.getByText("Ready to use. No sign-in needed.")).toBeInTheDocument()
    expect(docs.queryByRole("button")).not.toBeInTheDocument()
  })

  it("closes", async () => {
    const { user, onClose } = renderView()

    await user.click(screen.getByRole("button", { name: "Close Connections" }))

    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe("signing in", () => {
  beforeEach(() => {
    server.mine = [connection("clickup", "ClickUp")]
  })

  it("opens the service's page, waits, and says who connected", async () => {
    const page = allowSignIn() as { opener: unknown }
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(open).toHaveBeenCalledExactlyOnceWith(SIGN_IN_URL, "_blank")
    expect(page.opener).toBeNull()
    expect(screen.getByRole("link", { name: "Open again" })).toHaveAttribute("href", SIGN_IN_URL)
    expect(screen.queryByRole("button", { name: "Connect ClickUp" })).not.toBeInTheDocument()

    await act(() => vi.advanceTimersByTimeAsync(4_000))
    expect(toast.success).not.toHaveBeenCalled()

    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "Alice", connectedAt: 9 }) })]
    await act(() => vi.advanceTimersByTimeAsync(2_000))

    expect(await screen.findByText("Connected as Alice")).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("ClickUp connected as Alice")
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()

    const reads = server.reads("/api/connections").length
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(server.reads("/api/connections")).toHaveLength(reads)
  })

  it("looks again as soon as the person comes back to the window", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.mine = [connection("clickup", "ClickUp", { status: status("connected") })]
    act(() => void window.dispatchEvent(new Event("focus")))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("ClickUp connected"))
  })

  it.each([
    ["machine", () => window.history.replaceState(null, "", "/d/other/")],
    ["signed-in account", () => setActiveIdentity("u_bob")],
  ] as const)("opens no page, and waits for none, when the %s changed while the sign-in started", async (_what, change) => {
    server.on("POST", "/api/connections/clickup/sign-in", () => {
      change()
      return json({ url: SIGN_IN_URL, expiresAt: 0 })
    })
    open.mockReturnValue({ opener: window })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText(/You switched to another machine or account/)).toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
  })

  it("gives the page as a link when the browser would not open it", async () => {
    allowSignIn(null)
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    const link = await screen.findByRole("link", { name: "Open sign-in page" })
    expect(link).toHaveAttribute("href", SIGN_IN_URL)
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"))
  })

  it("keeps waiting while the view is closed", async () => {
    allowSignIn()
    const { user, unmount } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    unmount()

    server.mine = [connection("clickup", "ClickUp", { status: status("connected") })]
    await act(() => vi.advanceTimersByTimeAsync(2_000))

    expect(toast.success).toHaveBeenCalledWith("ClickUp connected")
  })

  it("can be given up, so the page left open cannot finish it", async () => {
    allowSignIn()
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json({ ok: true }))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    await user.click(await screen.findByRole("button", { name: "Cancel signing in to ClickUp" }))

    expect(screen.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{}]))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("says when it could not be given up", async () => {
    allowSignIn()
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json({ error: "The server is busy." }, 503))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    await user.click(await screen.findByRole("button", { name: "Cancel signing in to ClickUp" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not cancel the ClickUp sign-in. The server is busy."))
    expect(screen.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("shows the account when the page finished just before it was given up", async () => {
    allowSignIn()
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => {
      server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "Alice" }) })]
      return json({ ok: true })
    })
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    await user.click(await screen.findByRole("button", { name: "Cancel signing in to ClickUp" }))

    expect(await screen.findByText("Connected as Alice")).toBeInTheDocument()
  })

  it("stops waiting after ten minutes", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000 + 2_000))

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("ran out of time"))
    expect(screen.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("stops waiting after ten minutes even while the server cannot be reached", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    server.on("GET", "/api/connections", () => Promise.reject(new TypeError("Failed to fetch")))

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("ran out of time"))
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
  })

  it("says nothing of the time once connected", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    server.mine = [connection("clickup", "ClickUp", { status: status("connected") })]
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.success).toHaveBeenCalledOnce()

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))

    expect(toast.error).not.toHaveBeenCalled()
  })

  it("says why it could not start", async () => {
    server.on("POST", "/api/connections/clickup/sign-in", () => json({ error: "ClickUp did not answer." }, 502))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("ClickUp did not answer.")).toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
  })

  it("never opens anything but a web page", async () => {
    server.on("POST", "/api/connections/clickup/sign-in", () => json({ url: "javascript:alert(1)", expiresAt: 0 }))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("The server sent a sign-in page that cannot be opened.")).toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
  })

  it("asks to sign in again once a sign-in ran out, with the reason", async () => {
    server.mine = [connection("clickup", "ClickUp", { status: status("expired", { problem: "ClickUp signed you out." }) })]
    allowSignIn()
    const { user } = renderView()

    expect(await screen.findByText("ClickUp signed you out.")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Sign in again to ClickUp" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
  })

  it("waits for a new sign-in when switching accounts", async () => {
    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "old", connectedAt: 5 }) })]
    allowSignIn()
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Options for ClickUp" }))
    await user.click(await screen.findByRole("menuitem", { name: "Switch account" }))
    await screen.findByText("Waiting for you to finish signing in…")
    await act(() => vi.advanceTimersByTimeAsync(4_000))
    expect(toast.success).not.toHaveBeenCalled()

    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "new", connectedAt: 6 }) })]
    await act(() => vi.advanceTimersByTimeAsync(2_000))

    expect(toast.success).toHaveBeenCalledWith("ClickUp connected as new")
  })

  it("disconnects after asking", async () => {
    server.mine = [connection("clickup", "ClickUp", { status: status("connected") })]
    server.on("POST", "/api/connections/clickup/disconnect", () => {
      server.mine = [connection("clickup", "ClickUp")]
      return json(status("disconnected"))
    })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Options for ClickUp" }))
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect" }))
    const dialog = within(await screen.findByRole("alertdialog", { name: "Disconnect ClickUp?" }))
    await user.click(dialog.getByRole("button", { name: "Disconnect" }))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(server.sent("POST", "/api/connections/clickup/disconnect")).toHaveLength(1)
  })
})

describe("a connection that takes a key", () => {
  it("asks for it, with where to find it", async () => {
    server.mine = [connection("keys", "Keyword Tool", {
      presetId: "keywordtool",
      auth: "key",
      keyHelp: { text: "Under API access.", url: "https://keywordtool.example.com" },
    })]
    server.on("POST", "/api/connections/keys/key", () => {
      server.mine = [connection("keys", "Keyword Tool", { presetId: "keywordtool", auth: "key", status: status("connected") })]
      return json(status("connected"))
    })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Connect Keyword Tool" }))
    expect(dialog.getByText(/Under API access\./)).toBeInTheDocument()
    expect(dialog.getByRole("link", { name: "Get your key" })).toHaveAttribute("href", "https://keywordtool.example.com")
    const field = dialog.getByLabelText("API key")
    expect(field).toHaveAttribute("type", "password")
    expect(dialog.getByRole("button", { name: "Connect" })).toBeDisabled()
    await user.type(field, " secret ")
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.sent("POST", "/api/connections/keys/key")).toEqual([{ key: "secret" }])
    expect(toast.success).toHaveBeenCalledWith("Keyword Tool connected")
    expect(await screen.findByText("Connected")).toBeInTheDocument()
  })

  it("shows why a key was refused", async () => {
    server.mine = [connection("keys", "Keyword Tool", { presetId: "keywordtool", auth: "key" })]
    server.on("POST", "/api/connections/keys/key", () => json({ error: "That key does not work." }, 400))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Connect Keyword Tool" }))
    await user.type(dialog.getByLabelText("API key"), "wrong")
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    expect(await dialog.findByText("That key does not work.")).toBeInTheDocument()
  })
})

describe("the accounts of whoever manages connections", () => {
  it("signs in to a shared one for everyone, and finishes a setup", async () => {
    server.shared = true
    server.mine = [
      connection("analytics", "Analytics", { kind: "shared" }),
      connection("slack", "Slack", { ready: false }),
    ]
    const { user } = renderView()

    expect((await tile("Analytics")).getByRole("button", { name: "Connect Analytics" })).toBeInTheDocument()
    await user.click((await tile("Slack")).getByRole("button", { name: "Finish setup" }))

    expect(screen.getByRole("tab", { name: "Manage" })).toHaveAttribute("aria-selected", "true")
  })
})

describe("the accounts of a personal server's owner, who adds a service by connecting it", () => {
  const ADMIN = "/api/connections/admin"

  /** Adds what Connect asks for, as the server would; `key` for a service that takes one. */
  function acceptConnect(id: string, key = false) {
    server.on("POST", ADMIN, (body) => {
      const { name, presetId } = body as NewConnector
      const added = connector(id, name, { presetId, ...(key && { auth: { type: "key", header: "Authorization", prefix: "Bearer " } }) })
      server.admin = { ...server.admin, connectors: [...server.admin.connectors, added] }
      server.mine = [...server.mine, connection(id, name, { presetId, ...(key && { auth: "key" }) })]
      return json(added)
    })
  }

  it("lists the services not added yet, grouped as the service list groups them, after the ones added", async () => {
    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "me@example.com" }) })]
    renderView()

    const own = within(await screen.findByRole("region", { name: "Your accounts" }))
    expect(own.getByText("Connected as me@example.com")).toBeInTheDocument()
    const services = within(await screen.findByRole("region", { name: "Connect a service" }))
    const group = (name: string) => within(services.getByRole("region", { name })).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))
    expect(group("Google")).toEqual(["Google Workspace", "Google Analytics"])
    expect(group("Work")).toEqual(["Slack"])
    expect(group("Marketing")).toEqual(["Keyword Tool"])
    expect(services.queryByRole("listitem", { name: "ClickUp" })).not.toBeInTheDocument()
  })

  it("lists them before anything is added", async () => {
    renderView()

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(screen.queryByText("Add your first connection")).not.toBeInTheDocument()
  })

  it("adds one as the owner's own, with every tool, and signs in to it in the same click", async () => {
    acceptConnect("clickup-1")
    server.on("POST", "/api/connections/clickup-1/sign-in", () => json({ url: SIGN_IN_URL, expiresAt: 0 }))
    open.mockReturnValue({ opener: window })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    const own = within(await screen.findByRole("region", { name: "Your accounts" }))
    expect(await own.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(open).toHaveBeenCalledExactlyOnceWith(SIGN_IN_URL, "_blank")
    expect(server.sent("POST", ADMIN)).toEqual([
      { presetId: "clickup", name: "ClickUp", kind: "personal", audience: { everyone: true }, tools: { mode: "all" } },
    ])
    expect(screen.queryByRole("button", { name: "Connect ClickUp" })).not.toBeInTheDocument()
  })

  it("sets up Slack's sign-in app first, then carries on to the sign-in", async () => {
    acceptConnect("slack-1")
    server.on("PUT", "/api/connections/apps/slack", () => json({ ok: true }))
    server.on("POST", "/api/connections/slack-1/sign-in", () => json({ url: "https://slack.example.com/oauth", expiresAt: 0 }))
    open.mockReturnValue({ opener: window })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect Slack" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Set up Slack sign-in" }))
    await user.type(dialog.getByLabelText("Client ID"), "client-1")
    await user.type(dialog.getByLabelText("Client secret"), "shh")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({ presetId: "slack", appId: "slack" })])
    expect(open).toHaveBeenCalledWith("https://slack.example.com/oauth", "_blank")
  })

  it("asks for the key of one that takes a key, and adds it with the key", async () => {
    acceptConnect("keys-1", true)
    server.on("POST", "/api/connections/keys-1/key", () => {
      server.mine = [connection("keys-1", "Keyword Tool", { presetId: "keywordtool", auth: "key", status: status("connected") })]
      return json(status("connected"))
    })
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Connect Keyword Tool" }))
    expect(dialog.getByRole("link", { name: "Get your key" })).toHaveAttribute("href", "https://keywordtool.example.com")
    expect(server.sent("POST", ADMIN)).toEqual([])
    await user.type(dialog.getByLabelText("API key"), "secret")
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.sent("POST", ADMIN)).toEqual([expect.objectContaining({ presetId: "keywordtool", kind: "personal" })])
    expect(server.sent("POST", "/api/connections/keys-1/key")).toEqual([{ key: "secret" }])
    expect(toast.success).toHaveBeenCalledWith("Keyword Tool connected")
    expect(await within(await screen.findByRole("region", { name: "Your accounts" })).findByText("Connected")).toBeInTheDocument()
  })

  it("keeps a key that did not work on the one it added, so trying again adds no other", async () => {
    acceptConnect("keys-1", true)
    server.on("POST", "/api/connections/keys-1/key", () => json({ error: "That key does not work." }, 400))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Connect Keyword Tool" }))
    await user.type(dialog.getByLabelText("API key"), "wrong")
    await user.click(dialog.getByRole("button", { name: "Connect" }))
    expect(await dialog.findByText("That key does not work.")).toBeInTheDocument()
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    await waitFor(() => expect(server.sent("POST", "/api/connections/keys-1/key")).toHaveLength(2))
    expect(server.sent("POST", ADMIN)).toHaveLength(1)
    await user.click(dialog.getByRole("button", { name: "Cancel" }))
    expect(await within(await screen.findByRole("region", { name: "Your accounts" })).findByRole("listitem", { name: "Keyword Tool" })).toBeInTheDocument()
  })

  describe("when the machine or account on screen changes while it is being added", () => {
    const SWITCHES = [
      ["machine", () => window.history.replaceState(null, "", "/d/other/")],
      ["signed-in account", () => setActiveIdentity("u_bob")],
    ] as const

    /** Adds the service, and switches while doing so. */
    function addThenSwitch(id: string, key: boolean, change: () => void) {
      server.on("POST", ADMIN, (body) => {
        const { name, presetId } = body as NewConnector
        change()
        return json(connector(id, name, { presetId, ...(key && { auth: { type: "key", header: "Authorization", prefix: "Bearer " } }) }))
      })
    }

    it.each(SWITCHES)("sends the key nowhere once the %s changed", async (_what, change) => {
      addThenSwitch("keys-1", true, change)
      const { user } = renderView()

      await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
      const dialog = within(await screen.findByRole("dialog", { name: "Connect Keyword Tool" }))
      await user.type(dialog.getByLabelText("API key"), "secret")
      await user.click(dialog.getByRole("button", { name: "Connect" }))

      expect(await dialog.findByText(/You switched to another machine or account/)).toBeInTheDocument()
      expect(server.sent("POST", "/api/connections/keys-1/key")).toEqual([])
      expect(server.sent("POST", "/hub/other/api/connections/keys-1/key")).toEqual([])
    })

    it.each(SWITCHES)("opens no sign-in page, and waits for none, when the %s changed while it started", async (_what, change) => {
      acceptConnect("clickup-1")
      server.on("POST", "/api/connections/clickup-1/sign-in", () => {
        change()
        return json({ url: SIGN_IN_URL, expiresAt: 0 })
      })
      open.mockReturnValue({ opener: window })
      const { user } = renderView()

      await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("You switched to another machine or account")))
      expect(open).not.toHaveBeenCalled()
      expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
    })

    it.each(SWITCHES)("starts no sign-in once the %s changed", async (_what, change) => {
      addThenSwitch("clickup-1", false, change)
      const { user } = renderView()

      await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

      expect(await screen.findByText(/You switched to another machine or account/)).toBeInTheDocument()
      expect(server.sent("POST", "/api/connections/clickup-1/sign-in")).toEqual([])
      expect(server.sent("POST", "/hub/other/api/connections/clickup-1/sign-in")).toEqual([])
      expect(open).not.toHaveBeenCalled()
    })
  })

  it("says why one could not be added, where it was asked for", async () => {
    server.on("POST", ADMIN, () => json({ error: "There are too many connections. Remove one first." }, 409))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    const tile = within(screen.getByRole("listitem", { name: "ClickUp" }))
    expect(await tile.findByText("There are too many connections. Remove one first.")).toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
  })

  it("offers nothing to add where connections are shared, so only what was added shows", async () => {
    server.shared = true
    server.mine = [connection("clickup", "ClickUp")]
    renderView()

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(screen.queryByRole("region", { name: "Connect a service" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Connect Slack" })).not.toBeInTheDocument()
  })
})

describe("Connections as a main view", () => {
  const identity = (overrides: Partial<EditionIdentity>): EditionIdentity => ({
    edition: "team",
    user: { id: "u_alice", username: "alice", displayName: "Alice" },
    hubUser: null,
    can: () => false,
    ...overrides,
  })

  it("is for a personal server's owner and every signed-in account of a server with accounts, and for nobody else", () => {
    expect(CONNECTIONS_VIEW.isAvailable(identity({ edition: "personal", user: null, can: () => true }))).toBe(true)
    expect(CONNECTIONS_VIEW.isAvailable(identity({}))).toBe(true)
    expect(CONNECTIONS_VIEW.isAvailable(identity({ user: null }))).toBe(false)
    expect(CONNECTIONS_VIEW.isAvailable(identity({ edition: null, user: null }))).toBe(false)
  })

  it("opens the app when the address asks for it, once", () => {
    window.history.replaceState(null, "", "/?a=1#connections")

    expect(CONNECTIONS_VIEW.openOnStart?.()).toBe(true)
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/?a=1")
    expect(CONNECTIONS_VIEW.openOnStart?.()).toBe(false)
  })
})
