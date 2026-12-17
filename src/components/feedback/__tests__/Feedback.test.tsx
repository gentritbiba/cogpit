import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { __resetDeviceRevisionsForTest, pinActiveDevice, recordDeviceConnectionRevision } from "@/lib/device"
import { CheckAgainButton } from "../../AgentCheck/AgentCheckView"
import { agentCheck } from "../../AgentCheck/__tests__/fixtures"
import { GetStarted } from "../../home/GetStarted"
import FeedbackDialog from "../FeedbackDialog"
import { QuickFeedback } from "../QuickFeedback"
import { FeedbackHost } from "../FeedbackHost"
import { openFeedback, useFeedbackFlag } from "../preferences"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), jsonFetch: vi.fn(), feature: vi.fn() }))
vi.mock("@/lib/auth", () => mocks)
vi.mock("@/lib/telemetry", () => ({ reportUiFeature: mocks.feature }))

function info(usageData: boolean, windows = false) {
  mocks.authFetch.mockResolvedValue({ ok: true, json: async () => ({ system: "Cogpit 1 · windows 11.0 x64", usageData, windows }) })
}

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  info(true)
})

it("sends only on request, preserves failures and can retry without attachments or usage data", async () => {
  info(false)
  const pin = pinActiveDevice()
  render(<FeedbackDialog pin={pin} close={vi.fn()} />)
  const input = screen.getByRole("textbox", { name: "Message" })
  const send = screen.getByText("Send message")
  expect(send).toBeDisabled()
  const box = await screen.findByRole("checkbox")
  expect(box).toBeChecked()
  fireEvent.change(input, { target: { value: "hello" } })
  fireEvent.change(screen.getByLabelText(/Email for/), { target: { value: "a@example.org" } })
  expect(mocks.jsonFetch).not.toHaveBeenCalled()
  mocks.jsonFetch.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ status: 201 })
  fireEvent.click(send)
  await screen.findByRole("alert")
  expect(input).toHaveValue("hello")
  expect(mocks.jsonFetch).toHaveBeenCalledExactlyOnceWith("/api/feedback", {
    message: "hello", email: "a@example.org", system: "Cogpit 1 · windows 11.0 x64",
  }, { pin, signal: expect.any(AbortSignal) })
  fireEvent.click(box)
  fireEvent.click(send)
  await screen.findByText("Message sent.")
  expect(mocks.jsonFetch).toHaveBeenLastCalledWith("/api/feedback", { message: "hello", email: "a@example.org" }, { pin, signal: expect.any(AbortSignal) })
})

afterEach(() => {
  vi.useRealTimers()
  __resetDeviceRevisionsForTest()
  window.history.replaceState(null, "", "/")
})

it("refuses to send a private draft to a replacement host with the same device ID", async () => {
  window.history.replaceState(null, "", "/d/desk")
  recordDeviceConnectionRevision("desk", 2)
  render(<><FeedbackHost /><button onClick={openFeedback}>Contact</button></>)
  fireEvent.click(screen.getByText("Contact"))
  await screen.findByRole("checkbox")
  expect(mocks.authFetch).toHaveBeenCalledWith("/api/feedback", expect.objectContaining({
    pin: expect.objectContaining({ deviceId: "desk", revision: 2 }),
  }))
  const input = screen.getByLabelText("Message")
  fireEvent.change(input, { target: { value: "private" } })
  fireEvent.change(screen.getByLabelText(/Email for/), { target: { value: "a@example.org" } })
  recordDeviceConnectionRevision("desk", 3)
  fireEvent.click(screen.getByText("Send message"))
  expect(screen.getByRole("alert")).toHaveTextContent("device or account changed")
  expect(input).toHaveValue("private")
  expect(mocks.jsonFetch).not.toHaveBeenCalled()
})

it("pins both requests and stops further sends if only the hub knows about a switch", async () => {
  mocks.jsonFetch.mockResolvedValue({ status: 409 })
  const pin = pinActiveDevice()
  render(<FeedbackDialog pin={pin} close={vi.fn()} />)
  await screen.findByRole("checkbox")
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "private" } })
  fireEvent.click(screen.getByText("Send message"))
  expect(await screen.findByRole("alert")).toHaveTextContent("device or account changed")
  expect(mocks.authFetch.mock.calls[0][1].pin).toBe(pin)
  expect(mocks.jsonFetch.mock.calls[0][2].pin).toBe(pin)
  expect(screen.getByText("Send message")).toBeDisabled()
})

it("unlocks a stalled send, keeps the draft and never retries on its own", async () => {
  mocks.jsonFetch.mockReturnValue(new Promise(() => {}))
  const close = vi.fn()
  render(<FeedbackDialog pin={pinActiveDevice()} close={close} />)
  await screen.findByRole("checkbox")
  vi.useFakeTimers()
  const input = screen.getByLabelText("Message")
  fireEvent.change(input, { target: { value: "private" } })
  fireEvent.click(screen.getByText("Send message"))
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(screen.getByRole("alert")).toHaveTextContent("may have arrived")
  expect(mocks.jsonFetch.mock.calls[0][2].signal.aborted).toBe(true)
  expect(mocks.jsonFetch).toHaveBeenCalledOnce()
  expect(input).toHaveValue("private")
  expect(screen.getByText("Send message")).toBeEnabled()
  fireEvent.click(screen.getByText("Cancel"))
  expect(close).toHaveBeenCalledOnce()
})

it("opens from the app and desktop hooks without sending", async () => {
  render(<><FeedbackHost /><button onClick={openFeedback}>Contact</button></>)
  fireEvent.click(screen.getByText("Contact"))
  fireEvent.click(await screen.findByText("Cancel"))
  expect(window.__cogpitOpenFeedback).toBe(openFeedback)
  expect(mocks.jsonFetch).not.toHaveBeenCalled()
})

it("shows Windows answers only after a new manual result has no runnable agent", async () => {
  info(true, true)
  const missing = () => [agentCheck({ binary: null })]
  const state = { agents: missing(), checking: false, error: null, recheck: vi.fn() }
  const view = render(<CheckAgainButton check={state} />)
  expect(mocks.authFetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText("Check again"))
  expect(mocks.authFetch).not.toHaveBeenCalled()
  view.rerender(<CheckAgainButton check={{ ...state, agents: missing() }} />)
  fireEvent.click(await screen.findByText("Already installed?"))
  expect(mocks.jsonFetch).not.toHaveBeenCalled()
  mocks.jsonFetch.mockResolvedValue({ ok: true, json: async () => ({ recorded: true }) })
  fireEvent.click(screen.getByText("Works only in WSL"))
  await waitFor(() => expect(screen.queryByText("Neither")).toBeNull())
  expect(mocks.jsonFetch).toHaveBeenCalledExactlyOnceWith("/api/feedback/choice", { choice: "win_wsl" })
})

it("remembers dismissal without a request and hides links when usage is off", async () => {
  const first = render(<QuickFeedback topic="trial" />)
  fireEvent.click(await screen.findByText("Something missing?"))
  fireEvent.click(screen.getByText("Dismiss"))
  first.unmount()
  info(false, true)
  render(<><QuickFeedback topic="trial" /><QuickFeedback topic="windows" /></>)
  await waitFor(() => expect(mocks.authFetch).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole("button")).toBeNull()
  expect(mocks.jsonFetch).not.toHaveBeenCalled()
})

it("counts each checklist milestone once across revisits and honors the local setting", async () => {
  function Home({ projectName }: { projectName: string | null }) {
    const [, hide] = useFeedbackFlag("hidden")
    return <>
      <button onClick={() => hide(true)}>Hide</button>
      <GetStarted agent={{ ready: false, text: "Checking" }} projectName={projectName} folderButton={null}
        onCheckAgents={vi.fn()} onDismiss={vi.fn()} />
    </>
  }
  const view = render(<Home projectName={null} />)
  await screen.findByText("Something missing?")
  view.rerender(<Home projectName="sample" />)
  fireEvent.click(screen.getByText("Hide"))
  expect(screen.queryByText("Something missing?")).toBeNull()
  expect(screen.queryByText("Talk to the developer")).toBeNull()
  view.unmount()
  render(<Home projectName="sample" />)
  expect(mocks.feature.mock.calls).toEqual([["guide.open"], ["guide.folder_ready"]])
})
