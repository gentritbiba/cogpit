import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { showSession } from "@/__tests__/sessionContextMock"
import { connection, connectionsServer, resetConnections, type ConnectionsServer } from "@/components/connections/__tests__/connectionsUi"
import { AppProvider, type AppContextValue } from "@/contexts/AppContext"
import { setMe } from "@/lib/capabilities"
import { computeSessionDigest } from "../../../../shared/session/sessionDigest"
import { ChatInputSettings } from "../ChatInputSettings"

vi.mock("@/contexts/SessionContext", async () => (await import("@/__tests__/sessionContextMock")).withSessionHooks({
  useSessionContextOptional: () => null,
}))

const PATH = "/api/connections/session"
const dispatch = vi.fn()
let server: ConnectionsServer

function renderSettings(props: { isNewSession?: boolean; mobile?: boolean } = {}) {
  render(
    <AppProvider value={{ dispatch } as unknown as AppContextValue}>
      <ChatInputSettings
        agentKind="codex"
        selectedModel=""
        onModelChange={vi.fn()}
        selectedEffort="high"
        onEffortChange={vi.fn()}
        isNewSession={props.isNewSession ?? false}
        mobile={props.mobile}
      />
    </AppProvider>,
  )
}

beforeEach(() => {
  server = connectionsServer()
  server.session.connections = [{ ...connection("clickup", "ClickUp"), on: true }]
})

afterEach(() => {
  cleanup()
  resetConnections()
  dispatch.mockReset()
})

describe("the composer's connections", () => {
  it("are nothing before it knows who is asking", () => {
    setMe(null)
    renderSettings()

    expect(screen.queryByRole("button", { name: /^Connections/ })).not.toBeInTheDocument()
    expect(server.reads(PATH)).toEqual([])
  })

  it("know the open session and its agent", async () => {
    showSession({ sessionId: "s1", turns: [], digest: computeSessionDigest([]) })
    renderSettings()

    expect(await screen.findByRole("button", { name: "Connections" })).toBeInTheDocument()
    expect(server.reads(PATH)).toEqual([`${PATH}?id=s1`])
  })

  it("know the next session has no id yet, even while another is open", async () => {
    showSession({ sessionId: "s1", turns: [], digest: computeSessionDigest([]) })
    renderSettings({ isNewSession: true })

    expect(await screen.findByRole("button", { name: "Connections" })).toBeInTheDocument()
    expect(server.reads(PATH)).toEqual([`${PATH}?agent=codex`])
  })

  it("open Connections", async () => {
    renderSettings()

    await userEvent.click(await screen.findByRole("button", { name: "Connections" }))
    await userEvent.click(await screen.findByRole("button", { name: "Manage connections" }))

    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "OPEN_EXTENSION_VIEW", id: "connections" })
  })

  it("sit in the mobile settings sheet, which closes as they open Connections", async () => {
    renderSettings({ mobile: true })
    expect(screen.queryByRole("region", { name: "Connections" })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Session controls" }))
    await userEvent.click(await screen.findByRole("button", { name: "Manage" }))

    expect(dispatch).toHaveBeenCalledWith({ type: "OPEN_EXTENSION_VIEW", id: "connections" })
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Session controls" })).not.toBeInTheDocument())
  })

  it("stay in the simple view", async () => {
    localStorage.setItem("cogpit:simple-view", "1")
    try {
      renderSettings()

      expect(await screen.findByRole("button", { name: "Connections" })).toBeInTheDocument()
    } finally {
      localStorage.removeItem("cogpit:simple-view")
    }
  })
})
