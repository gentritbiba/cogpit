import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const api = vi.hoisted(() => ({ fetchScreenStatus: vi.fn(), setScreenMode: vi.fn() }))
vi.mock("@/lib/screenApi", () => api)

const { ScreenSharingSection } = await import("../ScreenSharingSection")

function statusWith(mode: string) {
  return { ok: true, value: { mode } }
}

async function openSection() {
  render(<ScreenSharingSection />)
  fireEvent.click(await screen.findByRole("button", { name: /Screen sharing/ }))
}

describe("ScreenSharingSection", () => {
  afterEach(() => vi.clearAllMocks())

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

  it("goes back to the saved choice when saving fails", async () => {
    api.fetchScreenStatus.mockResolvedValue(statusWith("view"))
    api.setScreenMode.mockResolvedValue({ ok: false, status: 403, code: "SCREEN_SETTINGS_LOCAL_ONLY", error: "Change it on that machine" })
    await openSection()

    fireEvent.click(screen.getByRole("radio", { name: /^Off/ }))

    expect(await screen.findByRole("alert")).toHaveTextContent("Change it on that machine")
    expect(screen.getByRole("radio", { name: /^View only/ })).toBeChecked()
  })
})
