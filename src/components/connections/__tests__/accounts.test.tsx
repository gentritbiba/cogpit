import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EditionIdentity } from "@/edition/contract"
import { commitDeviceSwitch, pinActiveDevice, setActiveIdentity } from "@/lib/device"
import type { NewConnector, SignInOutcome, SignInStart } from "../../../../shared/contracts/connections"
import { ConnectionsView } from "../ConnectionsView"
import { CONNECTIONS_VIEW } from "../registration"
import { __resetSignInsForTest } from "../signIn"
import { takeCardFor, takeStartHash } from "../startHash"
import { connection, connectionsServer, connector, json, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const SIGN_IN_URL = "https://app.clickup.example.com/oauth"

let server: ConnectionsServer
let open: ReturnType<typeof vi.fn>

/** How a sign-in under way stands, as a cancel of it says once it is over. */
const STILL_OPEN: SignInOutcome = { connected: false, account: null, failed: null, code: null }
/** The sign-in a switch to a code starts. */
const CODE_START: SignInStart = { url: "https://auth.example.com/google/begin?id=2", expiresAt: 0, attempt: "attempt-2", handoff: "code" }

/** A sign-in the service answers, in a tab the browser opened or blocked. */
/** The server starts sign-in `attempt-1`, which connected once the connection shows a new sign-in. */
function allowSignIn(page: object | null = { opener: window }, handoff: SignInStart["handoff"] = null) {
  open.mockReturnValue(page)
  const clickup = () => server.mine.find(({ id }) => id === "clickup")?.status
  let before: number | null = null
  server.on("POST", "/api/connections/clickup/sign-in", () => {
    before = clickup()?.connectedAt ?? null
    return json({ url: SIGN_IN_URL, expiresAt: 0, attempt: "attempt-1", handoff } satisfies SignInStart)
  })
  server.on("GET", "/api/connections/clickup/sign-in", () => {
    const now = clickup()
    const connected = now?.state === "connected" && now.connectedAt !== before
    return json({ connected, account: connected ? now.account : null, failed: null, code: null } satisfies SignInOutcome)
  })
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

  it("says why a sign-in that ends on the server did not connect, and stops waiting", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: null }))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.error).not.toHaveBeenCalled()

    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: "ClickUp did not accept this sign-in. Connect again." }))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("ClickUp did not accept this sign-in. Connect again.")
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
  })

  it("asks for the code Google's page shows when the sign-in waits for it, and says when it was wrong", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    expect(screen.queryByLabelText("Enter the code Google's page shows")).not.toBeInTheDocument()

    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: null, code: "needed" }))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    server.on("POST", "/api/connections/clickup/sign-in/code", () => json({ ok: true }))
    await user.type(await screen.findByLabelText("Enter the code Google's page shows"), "abc-234")
    await user.click(screen.getByRole("button", { name: "Connect" }))
    // For the sign-in it was shown for, whatever else was started meanwhile.
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in/code")).toEqual([{ attempt: "attempt-1", code: "abc-234" }]))
    expect(server.reads("/api/connections/clickup/sign-in").at(-1)).toBe("/api/connections/clickup/sign-in?attempt=attempt-1")
    await waitFor(() => expect(screen.queryByLabelText("Enter the code Google's page shows")).not.toBeInTheDocument())

    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: null, code: "wrong" }))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(await screen.findByText("That code is not right. Check it and enter it again.")).toBeInTheDocument()
    expect(screen.getByText("Waiting for you to finish signing in…")).toBeInTheDocument()
  })

  it("names Slack's page for a Slack sign-in through the sign-in service, without Google's training notice", async () => {
    allowSignIn()
    server.on("POST", "/api/connections/clickup/sign-in", () => json({ url: SIGN_IN_URL, expiresAt: 0, attempt: "attempt-1", handoff: "code", provider: "slack" } satisfies SignInStart))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    expect(screen.queryByText(/isn't used to train their models/)).not.toBeInTheDocument()

    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: null, code: "needed" }))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(await screen.findByLabelText("Enter the code Slack's page shows")).toBeInTheDocument()
  })

  it("tells people to keep their AI provider from training on Google data, for a sign-in with Cogpit's own app only", async () => {
    allowSignIn({ opener: window }, "return")
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    expect(await screen.findByText(/isn't used to train their models/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Cancel signing in to ClickUp" }))

    allowSignIn({ opener: window }, null)
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    expect(screen.queryByText(/isn't used to train their models/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Cancel signing in to ClickUp" }))

    // A server from before the sign-in service says nothing of how a sign-in comes back.
    server.on("POST", "/api/connections/clickup/sign-in", () => json({ url: SIGN_IN_URL, expiresAt: 0, attempt: "attempt-1" }))
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    expect(screen.queryByText(/isn't used to train their models/)).not.toBeInTheDocument()
  })

  it("cancels a sign-in whose browser did not come back to this computer, and starts another with a code", async () => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.on("POST", "/api/connections/clickup/sign-in", () => json(CODE_START))
    await user.click(screen.getByRole("button", { name: "Use a code instead" }))

    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{}, { handoff: "code" }]))
    expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{ attempt: "attempt-1" }])
    expect(open).toHaveBeenLastCalledWith(CODE_START.url, "_blank")
    expect(screen.queryByRole("button", { name: "Use a code instead" })).not.toBeInTheDocument()
  })

  it("keeps a sign-in whose cancel did not get through before another account came on screen, for its own account to go on with", async () => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => {
      setActiveIdentity("u_bob")
      return json({ error: "The server could not be reached." }, 502)
    })
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    await user.click(screen.getByRole("button", { name: "Use a code instead" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("You switched to another machine or account")))

    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    server.on("POST", "/api/connections/clickup/sign-in", () => json(CODE_START))
    act(() => setActiveIdentity(null))
    await user.click(await screen.findByRole("button", { name: "Use a code instead" }))
    await waitFor(() => expect(open).toHaveBeenLastCalledWith(CODE_START.url, "_blank"))
    expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{ attempt: "attempt-1" }, { attempt: "attempt-1" }])
  })

  it("starts one code sign-in for a double click, even when the first would have failed", async () => {
    allowSignIn({ opener: window }, "return")
    let answer = (_response: Response) => {}
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => new Promise<Response>((resolve) => {
      answer = resolve
    }))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.on("POST", "/api/connections/clickup/sign-in", () => json(CODE_START))
    await user.dblClick(screen.getByRole("button", { name: "Use a code instead" }))
    answer(json(STILL_OPEN))

    await waitFor(() => expect(open).toHaveBeenLastCalledWith(CODE_START.url, "_blank"))
    expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{ attempt: "attempt-1" }])
    expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{}, { handoff: "code" }])
    expect(screen.getByText("Waiting for you to finish signing in…")).toBeInTheDocument()
  })

  it("says the sign-in connected, rather than starting another with a code, when it connected first", async () => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json({ ...STILL_OPEN, connected: true, account: "dana@example.com" }))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    await user.click(screen.getByRole("button", { name: "Use a code instead" }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("ClickUp connected as dana@example.com"))
    expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{}])
    expect(open).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
  })

  it("starts the sign-in with a code for a card whose link is still saved, and for no card otherwise", async () => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    window.history.replaceState(null, "", "/#connections/card/card-2")
    expect(takeStartHash()).toBe(true)

    server.on("POST", "/api/connections/clickup/sign-in", () => json(CODE_START))
    await user.click(screen.getByRole("button", { name: "Use a code instead" }))

    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{}, { handoff: "code", card: "card-2" }]))
  })

  it("asks for a code for a sign-in on a machine through the hub, and answers for the card the address names", async () => {
    window.history.replaceState(null, "", "/d/box/#connections/card/card-1")
    expect(takeStartHash()).toBe(true)
    open.mockReturnValue({ opener: window })
    server.on("POST", "/hub/box/api/connections/clickup/sign-in", () => json({ url: SIGN_IN_URL, expiresAt: 0, attempt: "attempt-1", handoff: "code" } satisfies SignInStart))
    const { user } = renderView()

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    await waitFor(() => expect(server.sent("POST", "/hub/box/api/connections/clickup/sign-in")).toEqual([{ handoff: "code", card: "card-1" }]))
  })

  it("waits on its own sign-in, not on one another tab finished", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    // Another tab's sign-in connected; this one still waits for its code.
    server.mine = [connection("clickup", "ClickUp", { status: status("connected", { account: "Alice", connectedAt: 9 }) })]
    server.on("GET", "/api/connections/clickup/sign-in", () => json({ connected: false, account: null, failed: null, code: "needed" } satisfies SignInOutcome))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByLabelText("Enter the code Google's page shows")).toBeInTheDocument()

    // It names the account this sign-in connected, not the one the connection showed when it was read.
    server.on("GET", "/api/connections/clickup/sign-in", () => json({ connected: true, account: "dana@example.com", failed: null, code: null } satisfies SignInOutcome))
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("ClickUp connected as dana@example.com")
  })

  it("takes a card's link to the machine and account it was opened on, and to no other", async () => {
    window.history.replaceState(null, "", "/d/box/#connections/card/card-1")
    expect(takeStartHash()).toBe(true)
    open.mockReturnValue({ opener: window })
    const started = { url: SIGN_IN_URL, expiresAt: 0, attempt: "attempt-1", handoff: "code" } satisfies SignInStart
    server.on("POST", "/hub/other/api/connections/clickup/sign-in", () => json(started))
    server.on("POST", "/hub/box/api/connections/clickup/sign-in", () => json(started))
    // Another machine came on screen in the same tab.
    commitDeviceSwitch("other")
    const { user, unmount } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await waitFor(() => expect(server.sent("POST", "/hub/other/api/connections/clickup/sign-in")).toEqual([{ handoff: "code" }]))
    unmount()

    // Back on the machine it was for, it is gone: a switch left it behind.
    __resetSignInsForTest()
    window.history.replaceState(null, "", "/d/box/")
    renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await waitFor(() => expect(server.sent("POST", "/hub/box/api/connections/clickup/sign-in")).toEqual([{ handoff: "code" }]))
  })

  it("leaves a card's link behind at a switch of machine or account, even with nothing started meanwhile", async () => {
    allowSignIn()
    const { user } = renderView()
    const throughHistory = (path: string) => {
      window.history.pushState(null, "", path)
      window.dispatchEvent(new PopStateEvent("popstate"))
    }
    for (const away of [() => commitDeviceSwitch("other"), () => setActiveIdentity("u_bob"), () => throughHistory("/d/other/")]) {
      window.history.replaceState(null, "", "/#connections/card/card-1")
      setActiveIdentity("u_alice")
      expect(takeStartHash()).toBe(true)
      away()
      // Straight back, without a sign-in anywhere in between.
      throughHistory("/")
      setActiveIdentity("u_alice")
      expect(takeCardFor(pinActiveDevice())).toBeNull()
    }
    // The first account signed in after the link was opened is its own.
    window.history.replaceState(null, "", "/#connections/card/card-2")
    setActiveIdentity(null)
    expect(takeStartHash()).toBe(true)
    setActiveIdentity("u_alice")
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{ card: "card-2" }]))
  })

  it("takes a card's link to no other account signed in on the same machine", async () => {
    window.history.replaceState(null, "", "/#connections/card/card-1")
    setActiveIdentity("u_alice")
    expect(takeStartHash()).toBe(true)
    allowSignIn()
    setActiveIdentity("u_bob")
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in")).toEqual([{}]))
  })

  it("opens nothing for a switch to a code that comes back after Cancel, and cancels what it started", async () => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")
    expect(open).toHaveBeenCalledTimes(1)

    let answer = (_response: Response) => {}
    server.on("POST", "/api/connections/clickup/sign-in", () => new Promise<Response>((resolve) => {
      answer = resolve
    }))
    await user.click(screen.getByRole("button", { name: "Use a code instead" }))
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/sign-in")).toHaveLength(2))
    await user.click(screen.getByRole("button", { name: "Cancel signing in to ClickUp" }))
    answer(json(CODE_START))

    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{ attempt: "attempt-1" }, { attempt: "attempt-1" }, { attempt: "attempt-2" }]))
    expect(open).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("Waiting for you to finish signing in…")).not.toBeInTheDocument()
  })

  it("takes no failure for the sign-in that was read after another account came on screen", async () => {
    allowSignIn()
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.on("GET", "/api/connections/clickup/sign-in", () => {
      setActiveIdentity("u_bob")
      return json({ failed: "Bob's sign-in to ClickUp did not connect." })
    })
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(toast.error).not.toHaveBeenCalled()

    // Back as the account that started it, it is still waiting.
    server.on("GET", "/api/connections/clickup/sign-in", () => json({ failed: null }))
    act(() => setActiveIdentity(null))
    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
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

  it.each([
    ["start", "/api/connections/clickup/sign-in"],
    ["cancel", "/api/connections/clickup/cancel-sign-in"],
  ] as const)("says nothing of the account left behind when a switch to a code fails at its %s after another account came on screen", async (_step, path) => {
    allowSignIn({ opener: window }, "return")
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))
    await screen.findByText("Waiting for you to finish signing in…")

    server.on("POST", path, () => {
      setActiveIdentity("u_bob")
      return json({ error: "The sign-in service at auth.alice.example could not be reached." }, 502)
    })
    await user.click(screen.getByRole("button", { name: "Use a code instead" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("You switched to another machine or account")))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining("auth.alice.example"))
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
    server.on("POST", "/api/connections/clickup/cancel-sign-in", () => json(STILL_OPEN))
    const { user } = renderView()
    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    await user.click(await screen.findByRole("button", { name: "Cancel signing in to ClickUp" }))

    expect(screen.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    // That sign-in alone: one in another tab goes on.
    await waitFor(() => expect(server.sent("POST", "/api/connections/clickup/cancel-sign-in")).toEqual([{ attempt: "attempt-1" }]))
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
      return json({ ...STILL_OPEN, connected: true, account: "Alice" })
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

  it("says why a connected account does not work yet, in the service's words", async () => {
    const problem = 'Slack did not accept the connection. Slack said: "App is not enabled for Slack MCP server access."'
    server.mine = [connection("slack", "Slack", { status: status("connected", { account: "Honest Digital", problem }) })]
    renderView()

    expect(await screen.findByText(`Connected as Honest Digital, but it does not work yet. ${problem}`)).toBeInTheDocument()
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
