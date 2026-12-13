import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ScreenHostState } from "../../../../shared/screen/types"

const api = vi.hoisted(() => ({ fetchScreenStatus: vi.fn(), setScreenMode: vi.fn() }))
vi.mock("@/lib/screenApi", () => api)
const live = vi.hoisted(() => ({ state: null as ScreenHostState | null }))
vi.mock("@/hooks/useScreenEvents", () => ({ useScreenEvents: () => live.state }))

const { ScreenSharingSection } = await import("../ScreenSharingSection")

function statusWith(mode: string) {
  return { ok: true, value: { mode } }
}

async function openSection() {
  render(<ScreenSharingSection />)
  fireEvent.click(await screen.findByRole("button", { name: /Screen sharing/ }))
}

describe("ScreenSharingSection", () => {
  afterEach(() => {
    vi.clearAllMocks()
    live.state = null
  })

  it("stays out of the dialog on a server without Screen", async () => {
    api.fetchScreenStatus.mockResolvedValue({ ok: false, status: 404, code: null, error: "Not found" })
    const { container } = render(<ScreenSharingSection />)
    await waitFor(() => expect(api.fetchScreenStatus).toHaveBeenCalledWith("local"))
    expect(container).toBeEmptyDOMElement()
  })

  it("explains each choice and saves the one picked on this machine", async () => {
    api.fetchScreenStatus.mockResolvedValue(statusWith("off"))
    api.setScreenMode.mockResolvedValue({ ok: true, value: {} })
    await openSection()

    expect(screen.getByText("Nobody can see or use this computer’s screen through Cogpit.")).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: /^Off/ })).toBeChecked()
    fireEvent.click(screen.getByRole("radio", { name: /View and control/ }))

    await waitFor(() => expect(api.setScreenMode).toHaveBeenCalledWith("local", "control"))
    expect(screen.getByRole("radio", { name: /View and control/ })).toBeChecked()
  })

  it("follows the mode as it changes while the dialog is open, as after Stop on the banner", async () => {
    api.fetchScreenStatus.mockResolvedValue(statusWith("control"))
    live.state = { mode: "control", presence: [], agentActivity: null }
    const { rerender } = render(<ScreenSharingSection />)
    fireEvent.click(await screen.findByRole("button", { name: /Screen sharing/ }))
    expect(screen.getByRole("radio", { name: /View and control/ })).toBeChecked()

    live.state = { mode: "off", presence: [], agentActivity: null }
    act(() => rerender(<ScreenSharingSection />))
    expect(screen.getByRole("radio", { name: /^Off/ })).toBeChecked()
  })

  it("keeps a Stop that arrives while the first read or a save is still out", async () => {
    let answer: (value: unknown) => void = () => {}
    api.fetchScreenStatus.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    live.state = { mode: "off", presence: [], agentActivity: null }
    const { rerender } = render(<ScreenSharingSection />)
    await act(async () => answer(statusWith("control")))
    fireEvent.click(await screen.findByRole("button", { name: /Screen sharing/ }))
    expect(screen.getByRole("radio", { name: /^Off/ })).toBeChecked()

    let saved: (value: unknown) => void = () => {}
    api.setScreenMode.mockReturnValue(new Promise((resolve) => { saved = resolve }))
    fireEvent.click(screen.getByRole("radio", { name: /^View only/ }))
    live.state = { mode: "view", presence: [], agentActivity: null }
    act(() => rerender(<ScreenSharingSection />))
    live.state = { mode: "off", presence: [], agentActivity: null }
    act(() => rerender(<ScreenSharingSection />))
    await act(async () => saved({ ok: true, value: {} }))
    expect(screen.getByRole("radio", { name: /^Off/ })).toBeChecked()
  })

  it("goes back to the saved choice when saving fails", async () => {
    api.fetchScreenStatus.mockResolvedValue(statusWith("view"))
    api.setScreenMode.mockResolvedValue({ ok: false, status: 403, code: "SCREEN_SETTINGS_LOCAL_ONLY", error: "Change it on that machine" })
    await openSection()

    fireEvent.click(screen.getByRole("radio", { name: /^Off/ }))

    expect(await screen.findByRole("alert")).toHaveTextContent("Change it on that machine")
    expect(screen.getByRole("radio", { name: /^View only/ })).toBeChecked()
  })
})
