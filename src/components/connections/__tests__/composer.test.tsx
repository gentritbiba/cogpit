import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setMe } from "@/lib/capabilities"
import type { SessionConnection, SwitchSessionConnectionRequest } from "../../../../shared/contracts/connections"
import { NO_CAPABILITIES } from "../../../../shared/contracts/identity"
import { ConnectionsChip, type ConnectionsChipProps } from "../composer/ConnectionsChip"
import { connection, connectionsServer, json, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const PATH = "/api/connections/session"

let server: ConnectionsServer

function inSession(id: string, name: string, overrides: Partial<SessionConnection> = {}): SessionConnection {
  return { ...connection(id, name), on: true, ...overrides }
}

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
  server = connectionsServer()
  server.session.connections = [
    inSession("gmail", "Gmail", { status: status("connected", { account: "alice@example.com" }) }),
    inSession("slack", "Slack", { status: status("connected"), on: false }),
    inSession("clickup", "ClickUp"),
  ]
  server.on("PUT", PATH, (body) => {
    const { connectorId, on } = body as SwitchSessionConnectionRequest
    server.session.connections = server.session.connections.map((other) => other.id === connectorId ? { ...other, on } : other)
    return json({ ...server.session, manage: server.manage })
  })
})

afterEach(resetConnections)

function renderChip(props: Partial<ConnectionsChipProps> = {}) {
  const onOpenConnections = vi.fn()
  const view = render(
    <ConnectionsChip sessionId="s1" agentKind="claude" isNewSession={false} onOpenConnections={onOpenConnections} {...props} />,
  )
  return { user: userEvent.setup(), onOpenConnections, ...view }
}

describe("the composer's connections", () => {
  it("count what agents can use, and list the rest", async () => {
    const { user } = renderChip()

    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    const list = within(await screen.findByRole("list", { name: "Connections" }))
    expect(list.getByText("Connected as alice@example.com")).toBeInTheDocument()
    expect(list.getByRole("switch", { name: "Use Gmail in this session" })).toBeChecked()
    expect(list.getByRole("switch", { name: "Use Slack in this session" })).not.toBeChecked()
    expect(list.getByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(server.reads(PATH)).toEqual([`${PATH}?id=s1`])
  })

  it("turn one on and off for this session", async () => {
    const { user } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    await user.click(await screen.findByRole("switch", { name: "Use Slack in this session" }))

    expect(screen.getByRole("switch", { name: "Use Slack in this session" })).toBeChecked()
    expect(await screen.findByText("Connections 2")).toBeInTheDocument()
    await waitFor(() => expect(server.sent("PUT", PATH)).toEqual([{ sessionId: "s1", connectorId: "slack", on: true }]))
  })

  it("go back when the server refuses", async () => {
    server.on("PUT", PATH, () => json({ error: "You can only view this session." }, 403))
    const { user } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    await user.click(await screen.findByRole("switch", { name: "Use Gmail in this session" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You can only view this session."))
    expect(screen.getByRole("switch", { name: "Use Gmail in this session" })).toBeChecked()
  })

  describe("switched faster than the server answers", () => {
    interface Sent { connectorId: string; on: boolean; answer(response?: Response): Promise<void> }
    /** The switches on their way, each answered when the test says so. */
    let sent: Sent[]

    beforeEach(() => {
      sent = []
      server.on("PUT", PATH, (body) => {
        const { connectorId, on } = body as SwitchSessionConnectionRequest
        // The server has heard it, and its answer says how everything stands right then.
        server.session.connections = server.session.connections.map((other) => other.id === connectorId ? { ...other, on } : other)
        const snapshot = json({ ...server.session, manage: server.manage })
        return new Promise((resolve) => {
          sent.push({ connectorId, on, answer: (response = snapshot) => act(async () => resolve(response)) })
        })
      })
    })

    const toggle = (name: string) => screen.getByRole("switch", { name: `Use ${name} in this session` })

    async function openList(props: Partial<ConnectionsChipProps> = {}) {
      const { user } = renderChip(props)
      if (!props.mobile) await user.click(await screen.findByRole("button", { name: "Connections 1" }))
      await screen.findByRole("list", { name: "Connections" })
      return user
    }

    it.each([{ mobile: false }, { mobile: true }])("keep both choices when the answers come back reversed, mobile=$mobile", async ({ mobile }) => {
      const user = await openList({ mobile })

      await user.click(toggle("Gmail"))
      await user.click(toggle("Slack"))
      expect(sent.map(({ connectorId, on }) => [connectorId, on])).toEqual([["gmail", false], ["slack", true]])

      await sent[1].answer()
      // Older than Slack's switch: it still has Slack off.
      await sent[0].answer()

      expect(toggle("Gmail")).not.toBeChecked()
      expect(toggle("Slack")).toBeChecked()
    })

    it("settle only the one an answer is for", async () => {
      const user = await openList()
      await user.click(toggle("Gmail"))
      await user.click(toggle("Slack"))

      await sent[0].answer()
      expect(toggle("Slack")).toBeChecked()
      await sent[1].answer(json({ error: "Not now." }, 503))

      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Not now.")
      expect(toggle("Slack")).not.toBeChecked()
      expect(toggle("Gmail")).not.toBeChecked()
    })

    it("send a second change of mind once the first was heard, and end on it", async () => {
      const user = await openList()
      await user.click(toggle("Gmail"))
      await user.click(toggle("Gmail"))
      expect(sent).toHaveLength(1)
      expect(toggle("Gmail")).toBeChecked()

      await sent[0].answer()
      expect(toggle("Gmail")).toBeChecked()
      expect(sent.map(({ on }) => on)).toEqual([false, true])
      await sent[1].answer()

      expect(toggle("Gmail")).toBeChecked()
    })

    it("go back to what the server last said when the second change of mind fails", async () => {
      const user = await openList()
      await user.click(toggle("Gmail"))
      await user.click(toggle("Gmail"))
      await sent[0].answer()
      await sent[1].answer(json({ error: "Not now." }, 503))

      expect(toggle("Gmail")).not.toBeChecked()
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Not now.")
    })

    it("stay with the session they were made in", async () => {
      const { user, rerender } = renderChip()
      await user.click(await screen.findByRole("button", { name: "Connections 1" }))
      await user.click(await screen.findByRole("switch", { name: "Use Slack in this session" }))
      server.session.connections = [inSession("slack", "Slack", { status: status("connected"), on: false })]

      rerender(<ConnectionsChip sessionId="s2" agentKind="claude" isNewSession={false} onOpenConnections={vi.fn()} />)
      await user.click(await screen.findByRole("button", { name: "Connections" }))
      await screen.findByRole("list", { name: "Connections" })
      expect(toggle("Slack")).not.toBeChecked()
      await sent[0].answer()

      expect(toggle("Slack")).not.toBeChecked()
      expect(server.sent("PUT", PATH)).toEqual([{ sessionId: "s1", connectorId: "slack", on: true }])
    })
  })

  it("cannot be switched by someone who may not", async () => {
    server.session.canSwitch = false
    const { user } = renderChip()

    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    await screen.findByRole("list", { name: "Connections" })
    expect(screen.queryByRole("switch")).not.toBeInTheDocument()
  })

  it("name the agent of a session not started yet, which has nothing to switch", async () => {
    const { user } = renderChip({ sessionId: null, isNewSession: true, agentKind: "codex" })

    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    expect(await screen.findByRole("button", { name: "Connect ClickUp" })).toBeInTheDocument()
    expect(screen.queryByRole("switch")).not.toBeInTheDocument()
    expect(server.reads(PATH)).toEqual([`${PATH}?agent=codex`])
  })

  it("start the same sign-in as the view", async () => {
    vi.stubGlobal("open", vi.fn(() => ({ opener: window })))
    server.on("POST", "/api/connections/clickup/sign-in", () => json({ url: "https://clickup.example.com", expiresAt: 0 }))
    const { user } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    await user.click(await screen.findByRole("button", { name: "Connect ClickUp" }))

    expect(await screen.findByText("Waiting for you to finish signing in…")).toBeInTheDocument()
    expect(window.open).toHaveBeenCalledWith("https://clickup.example.com", "_blank")
  })

  it("never send the message of the composer they sit in", async () => {
    server.session.connections = [inSession("keys", "Keyword Tool", { auth: "key" })]
    server.on("POST", "/api/connections/keys/key", () => json(status("connected")))
    const send = vi.fn()
    render(
      <form onSubmit={send}>
        <ConnectionsChip sessionId={null} agentKind="claude" isNewSession onOpenConnections={vi.fn()} />
      </form>,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: "Connections" }))
    await user.click(await screen.findByRole("button", { name: "Connect Keyword Tool" }))
    await user.type(await screen.findByLabelText("API key"), "secret{Enter}")

    await waitFor(() => expect(server.sent("POST", "/api/connections/keys/key")).toEqual([{ key: "secret" }]))
    expect(send).not.toHaveBeenCalled()
  })

  it("say when one signed out on its own", async () => {
    server.session.connections = [inSession("gmail", "Gmail", { status: status("expired") })]
    renderChip()

    expect(await screen.findByRole("button", { name: "Connections, one needs you to sign in again" })).toBeInTheDocument()
  })

  it("leave a shared sign-in to whoever manages connections", async () => {
    server.manage = false
    server.session.connections = [inSession("analytics", "Analytics", { kind: "shared" })]
    const { user, unmount } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections" }))
    expect(await screen.findByText("An admin has to connect it")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Connect Analytics" })).not.toBeInTheDocument()
    unmount()

    server.manage = true
    renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections" }))
    expect(await screen.findByRole("button", { name: "Connect Analytics" })).toBeInTheDocument()
  })

  it("tell a setup left to finish to whoever finishes it", async () => {
    server.session.connections = [inSession("notion", "Notion", { ready: false })]
    const { user, unmount } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections" }))
    expect(await screen.findByText("Setup is not finished")).toBeInTheDocument()
    unmount()

    server.manage = false
    renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections" }))
    expect(await screen.findByText("Waiting for an admin to finish setup")).toBeInTheDocument()
  })

  it("lead to the whole view", async () => {
    const { user, onOpenConnections } = renderChip()
    await user.click(await screen.findByRole("button", { name: "Connections 1" }))

    await user.click(await screen.findByRole("button", { name: "Manage connections" }))

    expect(onOpenConnections).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole("list", { name: "Connections" })).not.toBeInTheDocument())
  })

  it("are a section of the mobile settings", async () => {
    const { user, onOpenConnections } = renderChip({ mobile: true })

    const section = within(await screen.findByRole("region", { name: "Connections" }))
    expect(section.getByRole("switch", { name: "Use Gmail in this session" })).toBeInTheDocument()
    await user.click(section.getByRole("button", { name: "Manage" }))

    expect(onOpenConnections).toHaveBeenCalledOnce()
  })

  it("are hidden when there are none", async () => {
    server.session.connections = []
    const { container } = renderChip()

    await waitFor(() => expect(server.reads(PATH)).toHaveLength(1))
    expect(container).toBeEmptyDOMElement()
  })

  it("ask nothing for an agent that takes none", () => {
    const { container } = renderChip({ agentKind: "copilot" })

    expect(container).toBeEmptyDOMElement()
    expect(server.reads(PATH)).toEqual([])
  })

  it("ask nothing of a server with accounts nobody signed in to", () => {
    setMe({ authenticated: false, edition: "team", user: null, capabilities: NO_CAPABILITIES })
    const { container } = renderChip()

    expect(container).toBeEmptyDOMElement()
    expect(server.reads(PATH)).toEqual([])
  })
})
