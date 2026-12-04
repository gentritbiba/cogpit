import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetDeviceRevisionsForTest, recordDeviceConnectionRevision } from "@/lib/device"
import { saveKey } from "../api"
import { KeyDialog } from "../KeyDialog"
import { SignInAppDialog } from "../manage/SignInAppDialog"
import { CALLBACK_URL, connectionsServer, json, PRESETS, resetConnections, status, type ConnectionsServer } from "./connectionsUi"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const KEY = "/hub/box/api/connections/keys/key"
const APP = "/hub/box/api/connections/apps/slack"

let server: ConnectionsServer

beforeEach(() => {
  server = connectionsServer()
  // A machine reached through the hub, at the registry revision this page last saw.
  window.history.replaceState(null, "", "/d/box/")
  recordDeviceConnectionRevision("box", 1)
})

afterEach(() => {
  resetConnections()
  __resetDeviceRevisionsForTest()
})

function renderKeyDialog() {
  render(
    <KeyDialog
      target={{ name: "Keyword Tool", keyHelp: null, save: (key, pin) => saveKey("keys", key, pin) }}
      open
      onOpenChange={vi.fn()}
    />,
  )
  return within(screen.getByRole("dialog", { name: "Connect Keyword Tool" }))
}

function renderAppDialog() {
  render(
    <SignInAppDialog
      open
      onOpenChange={vi.fn()}
      setup={{ provider: "slack", app: null, additional: false }}
      apps={[]}
      presets={PRESETS}
      callbackUrl={CALLBACK_URL}
      shared={false}
    />,
  )
  return within(screen.getByRole("dialog", { name: "Set up Slack sign-in" }))
}

describe("a form that sends a secret", () => {
  it("sends the key to the machine it opened on", async () => {
    server.on("POST", KEY, () => json(status("connected")))
    const dialog = renderKeyDialog()
    const user = userEvent.setup()

    await user.type(dialog.getByLabelText("API key"), "secret")
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    await waitFor(() => expect(server.sent("POST", KEY)).toEqual([{ key: "secret" }]))
  })

  it("sends the key nowhere once the machine's connection changed while it was open", async () => {
    const dialog = renderKeyDialog()
    const user = userEvent.setup()
    await user.type(dialog.getByLabelText("API key"), "secret")

    act(() => void recordDeviceConnectionRevision("box", 2))
    await user.click(dialog.getByRole("button", { name: "Connect" }))

    expect(await dialog.findByText(/You switched to another machine or account/)).toBeInTheDocument()
    expect(server.sent("POST", KEY)).toEqual([])
    expect(server.sent("POST", "/api/connections/keys/key")).toEqual([])
  })

  it("sends a sign-in app's secret nowhere once the machine's connection changed while it was open", async () => {
    const dialog = renderAppDialog()
    const user = userEvent.setup()
    await user.type(dialog.getByLabelText("Client ID"), "client-1")
    await user.type(dialog.getByLabelText("Client secret"), "shh")

    act(() => void recordDeviceConnectionRevision("box", 2))
    await user.click(dialog.getByRole("button", { name: "Save" }))

    expect(await dialog.findByText(/You switched to another machine or account/)).toBeInTheDocument()
    expect(server.sent("PUT", APP)).toEqual([])
    expect(server.sent("PUT", "/api/connections/apps/slack")).toEqual([])
  })

  it("sends a sign-in app's secret to the machine it opened on", async () => {
    server.on("PUT", APP, () => json({ ok: true }))
    const dialog = renderAppDialog()
    const user = userEvent.setup()

    await user.type(dialog.getByLabelText("Client ID"), "client-1")
    await user.type(dialog.getByLabelText("Client secret"), "shh")
    await user.click(dialog.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(server.sent("PUT", APP)).toEqual([
      { provider: "slack", label: "Slack", clientId: "client-1", clientSecret: "shh" },
    ]))
  })
})
