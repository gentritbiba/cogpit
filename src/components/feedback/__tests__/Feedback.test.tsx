import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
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
  render(<FeedbackDialog close={vi.fn()} />)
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
  })
  fireEvent.click(box)
  fireEvent.click(send)
  await screen.findByText("Message sent.")
  expect(mocks.jsonFetch).toHaveBeenLastCalledWith("/api/feedback", { message: "hello", email: "a@example.org" })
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
