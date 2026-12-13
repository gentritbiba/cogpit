import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ScreenHostState } from "../../../shared/screen/types"

const watched = vi.hoisted(() => ({ devices: [] as string[], state: null as ScreenHostState | null }))
const stop = vi.hoisted(() => vi.fn())

vi.mock("@/hooks/useScreenEvents", () => ({
  useScreenEvents: (deviceId: string) => {
    watched.devices.push(deviceId)
    return watched.state
  },
}))
vi.mock("@/lib/screenApi", () => ({ stopScreenSharing: stop }))

const { ScreenShareBanner } = await import("@/components/ScreenShareBanner")

const SINCE = "2026-12-10T10:00:00Z"

describe("ScreenShareBanner", () => {
  beforeEach(() => {
    watched.devices = []
    watched.state = null
    // A remote machine is on show; the banner still speaks for this one.
    Object.defineProperty(window, "location", {
      value: { pathname: "/d/dev_x/", host: "localhost", hostname: "localhost", protocol: "http:" },
      writable: true,
      configurable: true,
    })
  })
  afterEach(() => vi.clearAllMocks())

  it("reads this machine's events whichever machine is on show, and shows nothing while nobody is on the screen", () => {
    watched.state = { mode: "control", presence: [], agentActivity: null }
    const { container } = render(<ScreenShareBanner />)
    expect(watched.devices.every((device) => device === "local")).toBe(true)
    expect(container).toBeEmptyDOMElement()
  })

  it("says who controls the screen, and Stop turns sharing off", async () => {
    watched.state = {
      mode: "control",
      presence: [
        { kind: "agent", label: "QA agent", sessionId: "s1", since: SINCE, control: true },
        { kind: "person", label: "Ana", device: "Laptop", since: SINCE, control: false },
      ],
      agentActivity: null,
    }
    stop.mockResolvedValue({ ok: true, value: undefined })
    render(<ScreenShareBanner />)

    expect(screen.getByRole("status")).toHaveTextContent("Your screen is being controlled by QA agent and watched by Ana (Laptop)")
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() => expect(stop).toHaveBeenCalledWith("local"))
  })

  it("says beside Stop when stopping fails, where a full-screen panel cannot hide it", async () => {
    watched.state = { mode: "view", presence: [{ kind: "person", label: "Ana", since: SINCE, control: false }], agentActivity: null }
    stop.mockResolvedValue({ ok: false, status: 503, error: "The server did not answer" })
    render(<ScreenShareBanner />)
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not stop screen sharing: The server did not answer")
    expect(screen.getByRole("status")).toContainElement(screen.getByRole("alert"))
  })

  it("says who watches", () => {
    watched.state = { mode: "view", presence: [{ kind: "person", label: "Ana", since: SINCE, control: false }], agentActivity: null }
    render(<ScreenShareBanner />)
    expect(screen.getByRole("status")).toHaveTextContent("Your screen is being watched by Ana")
  })
})
