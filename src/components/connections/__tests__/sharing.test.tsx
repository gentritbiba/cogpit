import { act, render, renderHook, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConnectionAudienceFieldProps, ConnectionSharing } from "@/edition/contract"
import { __installEditionUiForTest } from "@/edition/registry"
import { setMe } from "@/lib/capabilities"
import type { AdminConnector, NewConnector } from "../../../../shared/contracts/connections"
import { NO_CAPABILITIES } from "../../../../shared/contracts/identity"
import { ConnectionsView } from "../ConnectionsView"
import { useConnectionSharing } from "../sharing"
import { connectionsServer, connector, json, resetConnections, type ConnectionsServer } from "./connectionsUi"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

/** An edition's sharing that says what core handed it. */
function AudienceField({ audience, onAudienceChange, kind }: ConnectionAudienceFieldProps) {
  return (
    <fieldset aria-label="Sharing">
      <span>{kind ? `kind ${kind.value}` : "no kind"}</span>
      <button type="button" onClick={() => onAudienceChange({ everyone: false, userIds: ["u_bob"] })}>
        {audience.everyone ? "Everyone" : "Bob"}
      </button>
      {kind && <button type="button" onClick={() => kind.onChange("shared")}>Make it shared</button>}
    </fieldset>
  )
}

const SHARING: ConnectionSharing = {
  isAvailable: (identity) => identity.user !== null,
  AudienceField,
  People: ({ connector, children }: { connector: AdminConnector; children: React.ReactNode }) => (
    <>
      <span>people of {connector.name}</span>
      {children}
    </>
  ),
}

function signIn(): void {
  setMe({ authenticated: true, edition: "team", user: { id: "u_alice", username: "alice", displayName: "Alice" }, capabilities: NO_CAPABILITIES })
}

let server: ConnectionsServer

beforeEach(() => {
  server = connectionsServer()
})

afterEach(resetConnections)

async function openManage() {
  const user = userEvent.setup()
  render(<ConnectionsView onClose={vi.fn()} />)
  await user.click(await screen.findByRole("tab", { name: "Manage" }))
  await screen.findByText("Sign-in apps")
  return user
}

describe("sharing connections", () => {
  it("is nothing in personal Cogpit, which has no edition UI", () => {
    expect(renderHook(() => useConnectionSharing()).result.current).toBeNull()
  })

  it("is nothing where the edition says the active device has none", () => {
    __installEditionUiForTest({ connectionSharing: SHARING })
    const { result } = renderHook(() => useConnectionSharing())
    expect(result.current).toBeNull()

    act(signIn)

    expect(result.current).toBe(SHARING)
  })

  it("leaves Manage without the edition's parts while the device has none", async () => {
    __installEditionUiForTest({ connectionSharing: SHARING })
    server.admin.connectors = [connector("clickup", "ClickUp")]
    const user = await openManage()

    const row = within(await screen.findByRole("listitem", { name: "ClickUp" }))
    expect(row.getByText("All tools")).toBeInTheDocument()
    expect(row.queryByText(/people of/)).not.toBeInTheDocument()
    expect(row.queryByText("Personal")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^ClickUp/ }))
    expect(screen.queryByRole("group", { name: "Sharing" })).not.toBeInTheDocument()
  })

  it("puts the edition's parts in the forms and rows of Manage", async () => {
    __installEditionUiForTest({ connectionSharing: SHARING })
    signIn()
    server.shared = true
    server.admin.connectors = [connector("slack", "Slack")]
    server.on("POST", "/api/connections/admin", (body) => json(connector("new", (body as NewConnector).name, body as Partial<AdminConnector>)))
    const user = await openManage()

    const row = within(await screen.findByRole("listitem", { name: "Slack" }))
    expect(row.getByText("people of Slack")).toBeInTheDocument()
    expect(row.getByText("All tools")).toBeInTheDocument()
    expect(row.getByText("Personal")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Add connection" }))
    await user.click(await screen.findByRole("button", { name: /^Google Analytics/ }))
    const sharing = within(screen.getByRole("group", { name: "Sharing" }))
    expect(sharing.getByText("kind shared")).toBeInTheDocument()
    await user.click(sharing.getByRole("button", { name: "Everyone" }))
    await user.click(screen.getByRole("button", { name: "Add connection" }))
    expect(server.sent("POST", "/api/connections/admin")).toEqual([
      expect.objectContaining({ kind: "shared", audience: { everyone: false, userIds: ["u_bob"] } }),
    ])

    await user.click(await screen.findByRole("button", { name: "Done" }))
    await user.click(row.getByRole("button", { name: "Options for Slack" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    expect(within(await screen.findByRole("dialog", { name: "Edit Slack" })).getByText("no kind")).toBeInTheDocument()
  })
})
