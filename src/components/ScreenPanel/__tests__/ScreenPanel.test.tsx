import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { DevicePaneProvider, MachinesProvider } from "@/contexts/DevicePaneContext"
import type { ScreenStatusState } from "@/hooks/useScreenStatus"
import type { ScreenFrame, UseScreenSocket } from "@/hooks/useScreenSocket"
import type { WorkspacePanelContext } from "@/plugin-api"
import type { ScreenHostState, ScreenStatus } from "../../../../shared/screen/types"
import { MAC_PRIVACY_PANES } from "../../../../shared/screen/systemSettings"

// ── Doubles ──────────────────────────────────────────────────────────────

const refresh = vi.fn()
const input = vi.fn()
const send = vi.fn()
const retry = vi.fn()
const reconnect = vi.fn()
const api = vi.hoisted(() => ({
  setScreenMode: vi.fn(),
  requestScreenPermission: vi.fn(),
  readRemoteClipboard: vi.fn(),
  wakeScreenDisplay: vi.fn(),
}))
const copied = vi.hoisted(() => vi.fn(async (_text: string) => true))
const socketDevices: Array<string | null> = []

let statusState: ScreenStatusState = { kind: "loading" }
let events: ScreenHostState | null = null
let socket: Partial<UseScreenSocket> = {}

const recheckEvery: Array<number | null> = []
vi.mock("@/hooks/useScreenStatus", () => ({
  useScreenStatus: (_deviceId: string, _active: boolean, recheckMs: number | null = null) => {
    recheckEvery.push(recheckMs)
    return { state: statusState, refresh }
  },
}))
vi.mock("@/hooks/useScreenEvents", () => ({ useScreenEvents: () => events }))
vi.mock("@/hooks/useScreenSocket", () => ({
  useScreenSocket: (deviceId: string | null): UseScreenSocket => {
    socketDevices.push(deviceId)
    return {
      status: deviceId === null ? "idle" : "connected",
      connection: 1,
      failures: 0,
      hello: null,
      displays: [],
      hostState: null,
      frame: null,
      error: null,
      send,
      input,
      retry,
      reconnect,
      ...socket,
    }
  },
}))
vi.mock("@/lib/screenApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/screenApi")>()),
  ...api,
}))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyToClipboard: copied,
}))

const { ScreenPanel } = await import("@/components/ScreenPanel")

// ── Fixtures ─────────────────────────────────────────────────────────────

const DISPLAYS = [
  { id: "fake-0", name: "Fake 1", x: 0, y: 0, width: 1280, height: 800, scale: 1, primary: true },
  { id: "fake-1", name: "Fake 2", x: 1280, y: 0, width: 1920, height: 1080, scale: 1, primary: false },
]

function statusOf(overrides: Partial<ScreenStatus> = {}): ScreenStatus {
  return {
    platform: "linux",
    backend: "fake",
    available: true,
    displays: DISPLAYS,
    permissions: { capture: "granted", input: "granted" },
    clipboard: true,
    mode: "control",
    presence: [],
    agentActivity: null,
    ...overrides,
  }
}

function frameOf(): ScreenFrame {
  return {
    bitmap: { close: () => {} } as unknown as ImageBitmap,
    header: { type: "frame", seq: 1, display: "fake-0", width: 1280, height: 800, sourceWidth: 1280, sourceHeight: 800 },
    connection: 1,
  }
}

const CONTEXT: WorkspacePanelContext = {
  sessionId: null,
  sessionChangeKey: 0,
  projectPath: "/repo",
  hasFileChanges: false,
  canAccessHostFiles: true,
  canUseBrowser: true,
}

const closePanel = vi.fn()

function renderPanel(device = "local", active = true) {
  return render(
    <DevicePaneProvider value={device}>
      <ScreenPanel context={CONTEXT} active={active} closePanel={closePanel} />
    </DevicePaneProvider>,
  )
}

function ready(overrides: Partial<ScreenStatus> = {}): void {
  statusState = { kind: "ready", status: statusOf(overrides) }
}

describe("ScreenPanel", () => {
  beforeEach(() => {
    statusState = { kind: "loading" }
    events = null
    socket = {}
    socketDevices.length = 0
    recheckEvery.length = 0
    localStorage.clear()
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    Object.defineProperty(window, "location", {
      value: { pathname: "/", host: "localhost:19384", hostname: "localhost", protocol: "http:" },
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  describe("states", () => {
    it("checks first, without a socket", () => {
      renderPanel()
      expect(screen.getByRole("status")).toHaveTextContent("Checking the screen")
      expect(socketDevices.every((device) => device === null)).toBe(true)
    })

    it("asks for an update on a device without Screen", () => {
      statusState = { kind: "too-old" }
      renderPanel("dev_x")
      expect(screen.getByText("This machine needs an update")).toBeInTheDocument()
    })

    it("sends everyone but the administrator to them", () => {
      statusState = { kind: "forbidden" }
      renderPanel()
      expect(screen.getByText("Only the administrator can use this screen")).toBeInTheDocument()
    })

    it("offers a retry when the status could not be read", () => {
      statusState = { kind: "failed", error: "The machine did not answer" }
      renderPanel()
      expect(screen.getByText("The machine did not answer")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      expect(refresh).toHaveBeenCalled()
    })

    it("shows the core's reason when there is no screen to share", () => {
      ready({ available: false, reason: "This Wayland desktop has no screen-copy support" })
      renderPanel()
      expect(screen.getByText("This Wayland desktop has no screen-copy support")).toBeInTheDocument()
      expect(socketDevices.at(-1)).toBeNull()
    })

    it("says the person at this computer stopped sharing, and offers to turn it on again", async () => {
      ready()
      socket = { status: "stopped", error: { code: "SCREEN_STOPPED", message: "stopped", display: null } }
      api.setScreenMode.mockResolvedValue({ ok: true, value: {} })
      const view = renderPanel()
      expect(screen.getByText("Sharing was stopped on this computer")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull()

      // The server then turns sharing off; the socket closes with it.
      events = { mode: "off", presence: [], agentActivity: null }
      socket = {}
      view.rerender(
        <DevicePaneProvider value="local">
          <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
        </DevicePaneProvider>,
      )
      expect(screen.getByText("Sharing was stopped on this computer")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "View only" }))
      await waitFor(() => expect(api.setScreenMode).toHaveBeenCalledWith("local", "view"))

      // Turned on again: the panel streams instead of repeating the stop.
      events = { mode: "view", presence: [], agentActivity: null }
      view.rerender(
        <DevicePaneProvider value="local">
          <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
        </DevicePaneProvider>,
      )
      expect(screen.queryByText("Sharing was stopped on this computer")).toBeNull()
      expect(socketDevices.at(-1)).toBe("local")
    })

    it("names the device whose person stopped sharing, and checks again on request", () => {
      ready()
      socket = { status: "stopped", error: { code: "SCREEN_STOPPED", message: "stopped", display: null } }
      render(
        <MachinesProvider value={[{ id: "local", name: "This machine" }, { id: "dev_x", name: "Studio Mac" }]}>
          <DevicePaneProvider value="dev_x">
            <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
          </DevicePaneProvider>
        </MachinesProvider>,
      )
      expect(screen.getByText("Sharing was stopped on Studio Mac")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "View only" })).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "Check again" }))
      expect(retry).toHaveBeenCalled()
      expect(refresh).toHaveBeenCalled()
    })

    it("trusts the socket's hello over the status when the screen goes away", () => {
      ready()
      socket = { hello: statusOf({ available: false, reason: "The desktop session ended", displays: [] }) }
      renderPanel()
      expect(screen.getByText("The desktop session ended")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "Check again" }))
      expect(retry).toHaveBeenCalled()
      expect(refresh).toHaveBeenCalled()
    })

    it("lets the person at this machine turn sharing on", async () => {
      ready({ mode: "off" })
      api.setScreenMode.mockResolvedValue({ ok: true, value: {} })
      renderPanel()
      expect(socketDevices.at(-1)).toBeNull()

      fireEvent.click(screen.getByRole("button", { name: "View and control" }))

      await waitFor(() => expect(api.setScreenMode).toHaveBeenCalledWith("local", "control"))
      expect(refresh).toHaveBeenCalled()
    })

    it("says why turning sharing on failed", async () => {
      ready({ mode: "off" })
      api.setScreenMode.mockResolvedValue({ ok: false, status: 403, code: "SCREEN_SETTINGS_LOCAL_ONLY", error: "Only at that machine" })
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "View only" }))
      expect(await screen.findByRole("alert")).toHaveTextContent("Only at that machine")
    })

    it("offers the choice to a browser signed in to this machine from another computer, as Settings does", async () => {
      Object.defineProperty(window, "location", {
        value: { pathname: "/", host: "192.168.1.20:19384", hostname: "192.168.1.20", protocol: "http:" },
        writable: true,
        configurable: true,
      })
      ready({ mode: "off" })
      api.setScreenMode.mockResolvedValue({ ok: true, value: {} })
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "View only" }))
      await waitFor(() => expect(api.setScreenMode).toHaveBeenCalledWith("local", "view"))
    })

    it("sends anyone elsewhere to the machine itself, by name, to turn sharing on", () => {
      ready({ mode: "off" })
      render(
        <MachinesProvider value={[{ id: "dev_x", name: "Studio Mac" }]}>
          <DevicePaneProvider value="dev_x">
            <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
          </DevicePaneProvider>
        </MachinesProvider>,
      )
      expect(screen.getByText("Screen sharing is off on Studio Mac")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "View only" })).toBeNull()
    })

    it("follows the machine's events over the status it first read", () => {
      ready({ mode: "off" })
      events = { mode: "view", presence: [], agentActivity: null }
      renderPanel()
      expect(socketDevices.at(-1)).toBe("local")
    })

    it("asks for a missing permission and opens the Mac's settings pane on that Mac", async () => {
      ready({ backend: "macos", platform: "macos", permissions: { capture: "denied", input: "granted" } })
      api.requestScreenPermission.mockResolvedValue({ ok: true, value: {} })
      const open = vi.spyOn(window, "open").mockReturnValue(null)
      renderPanel()

      expect(screen.getByText("Screen Recording permission needed")).toBeInTheDocument()
      expect(screen.getByText(/remove Cogpit from the list and add it again/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }))
      expect(open).toHaveBeenCalledWith(MAC_PRIVACY_PANES.capture)

      fireEvent.click(screen.getByRole("button", { name: "Ask for Screen Recording" }))
      await waitFor(() => expect(api.requestScreenPermission).toHaveBeenCalledWith("local", "capture"))
      expect(refresh).toHaveBeenCalled()
    })

    it("explains a missing permission in the computer's own words when it gives them", () => {
      const reason = "Waiting for someone at this computer to approve the remote desktop dialog on its screen"
      ready({ backend: "portal", permissions: { capture: "prompt", input: "prompt" }, reason })
      renderPanel()
      expect(screen.getByText(reason)).toBeInTheDocument()
      expect(screen.queryByText(/The system asks someone at that machine/)).toBeNull()
    })

    it("reads the status again while a permission is missing, and stops once it is granted", () => {
      ready({ backend: "portal", permissions: { capture: "prompt", input: "prompt" } })
      const { rerender } = renderPanel()
      expect(recheckEvery.at(-1)).toBe(3_000)

      ready()
      rerender(
        <DevicePaneProvider value="local">
          <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
        </DevicePaneProvider>,
      )
      expect(recheckEvery.at(-1)).toBeNull()
    })

    it("keeps reading the status while the screen is unavailable, as when the core fails", () => {
      ready({ available: false, reason: "The screen core is not running", permissions: { capture: "unsupported", input: "unsupported" } })
      renderPanel()
      expect(screen.getByText("The screen core is not running")).toBeInTheDocument()
      expect(recheckEvery.at(-1)).toBe(3_000)
    })

    it("keeps the settings pane to a browser on that Mac", () => {
      ready({ backend: "macos", permissions: { capture: "prompt", input: "granted" } })
      renderPanel("dev_x")
      expect(screen.getByRole("button", { name: "Ask for Screen Recording" })).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull()
    })

    it("says so when the connection keeps failing and retries on request", () => {
      ready()
      socket = { status: "disconnected", failures: 3 }
      renderPanel()
      expect(screen.getByText("Lost the connection to the screen")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      expect(retry).toHaveBeenCalled()
      expect(refresh).toHaveBeenCalled()
    })

    it("keeps the last picture while it reconnects", () => {
      ready()
      socket = { status: "connecting", failures: 1, frame: frameOf() }
      renderPanel()
      expect(screen.getByText("Reconnecting…")).toBeInTheDocument()
    })

    it("closes the socket while the panel is hidden", () => {
      ready()
      renderPanel("local", false)
      expect(socketDevices.at(-1)).toBeNull()
    })
  })

  describe("live", () => {
    beforeEach(() => {
      ready()
      socket = { frame: frameOf(), displays: DISPLAYS, hello: statusOf() }
    })

    it("only watches until Control is chosen", () => {
      renderPanel()
      expect(screen.getByRole("img", { name: "Remote screen, view only" })).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "Control" }))

      expect(screen.getByRole("application", { name: "Remote screen" })).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Send keys" })).toBeInTheDocument()
    })

    it("offers no control on a view-only screen", () => {
      ready({ mode: "view" })
      renderPanel()
      expect(screen.queryByRole("button", { name: "Control" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Copy the screen's clipboard" })).toBeNull()
    })

    it("sends a key combination from the menu", async () => {
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      fireEvent.click(screen.getByRole("button", { name: "Send keys" }))
      fireEvent.click(await screen.findByRole("menuitem", { name: "Ctrl+Alt+Delete" }))
      expect(input).toHaveBeenCalledWith([{ type: "press", keys: ["ControlLeft", "AltLeft", "Delete"] }])
    })

    it("closes its socket while the page sits in the back/forward cache, and reconnects after", () => {
      renderPanel()
      expect(socketDevices.at(-1)).toBe("local")
      act(() => { window.dispatchEvent(new Event("pagehide")) })
      expect(socketDevices.at(-1)).toBeNull()
      act(() => { window.dispatchEvent(new Event("pageshow")) })
      expect(socketDevices.at(-1)).toBe("local")
    })

    describe("in full screen", () => {
      function enterFullScreen(root: Element): void {
        Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => root })
        act(() => { document.dispatchEvent(new Event("fullscreenchange")) })
      }

      afterEach(() => {
        Reflect.deleteProperty(document, "fullscreenElement")
        Reflect.deleteProperty(navigator, "keyboard")
      })

      it("opens its menus inside the panel, which is all the browser shows", async () => {
        const { container } = renderPanel()
        const root = container.firstElementChild!
        enterFullScreen(root)
        fireEvent.click(screen.getByRole("button", { name: "Control" }))
        fireEvent.click(screen.getByRole("button", { name: "Send keys" }))
        expect(root.contains(await screen.findByRole("menu"))).toBe(true)
      })

      it("shows its own messages inside the panel", async () => {
        api.readRemoteClipboard.mockResolvedValue({ ok: true, value: { text: null } })
        const { container } = renderPanel()
        const root = container.firstElementChild!
        enterFullScreen(root)
        fireEvent.click(screen.getByRole("button", { name: "Control" }))
        fireEvent.click(screen.getByRole("button", { name: "Copy the screen's clipboard" }))
        const message = await screen.findByText("The screen's clipboard holds no text")
        expect(root.contains(message)).toBe(true)
      })

      it("keeps Escape for the screen while it has control, where the browser can lock the keyboard", () => {
        const keyboard = { lock: vi.fn(async () => {}), unlock: vi.fn() }
        Object.defineProperty(navigator, "keyboard", { configurable: true, value: keyboard })
        const { container } = renderPanel()
        enterFullScreen(container.firstElementChild!)
        expect(keyboard.lock).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole("button", { name: "Control" }))
        expect(keyboard.lock).toHaveBeenCalledWith(["Escape"])
        fireEvent.click(screen.getByRole("button", { name: "View only" }))
        expect(keyboard.unlock).toHaveBeenCalled()
      })
    })

    it("copies the screen's clipboard here", async () => {
      api.readRemoteClipboard.mockResolvedValue({ ok: true, value: { text: "from the screen" } })
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      fireEvent.click(screen.getByRole("button", { name: "Copy the screen's clipboard" }))
      await waitFor(() => expect(copied).toHaveBeenCalledWith("from the screen"))
    })

    it("says so when the screen's clipboard holds no text", async () => {
      api.readRemoteClipboard.mockResolvedValue({ ok: true, value: { text: null } })
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      fireEvent.click(screen.getByRole("button", { name: "Copy the screen's clipboard" }))
      await waitFor(() => expect(api.readRemoteClipboard).toHaveBeenCalled())
      expect(copied).not.toHaveBeenCalled()
    })

    it("asks the core for frames of the panel's size on the chosen display", async () => {
      vi.useFakeTimers()
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
      renderPanel()
      act(() => vi.advanceTimersByTime(200))
      expect(send).toHaveBeenLastCalledWith({ type: "configure", display: "fake-0", maxWidth: 640, maxHeight: 400 })
      vi.useRealTimers()
    })

    it("keeps size, clipboard and full screen in a menu when the panel is narrow", async () => {
      vi.useFakeTimers()
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({ left: 0, top: 0, width: 285, height: 400, right: 285, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
      renderPanel()
      act(() => vi.advanceTimersByTime(200))
      vi.useRealTimers()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))

      expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull()
      expect(screen.queryByRole("radio", { name: "Fit to panel" })).toBeNull()
      expect(screen.getByRole("button", { name: "Send keys" })).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "More" }))
      expect(await screen.findByRole("menuitem", { name: "Full screen" })).toBeInTheDocument()
      expect(screen.getByRole("menuitem", { name: "Copy the screen’s clipboard" })).toBeInTheDocument()
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Actual size (1:1)" }))
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
      fireEvent.click(screen.getByRole("button", { name: "More" }))
      expect(await screen.findByRole("menuitemradio", { name: "Actual size (1:1)" })).toHaveAttribute("aria-checked", "true")
    })

    it("shows the same viewer once, counted", () => {
      const now = new Date().toISOString()
      events = {
        mode: "control",
        presence: [
          { kind: "person", label: "this computer", since: now, control: false },
          { kind: "person", label: "this computer", since: now, control: false },
        ],
        agentActivity: null,
      }
      renderPanel()
      const row = screen.getByRole("list", { name: "On this screen now" })
      expect(row.querySelectorAll("li")).toHaveLength(1)
      expect(row).toHaveTextContent("this computer (2 windows)watching")
    })

    it("lists who is on the screen and captions the agent's last action", () => {
      const now = new Date().toISOString()
      events = {
        mode: "control",
        presence: [
          { kind: "person", label: "Ana", device: "Laptop", since: now, control: false },
          { kind: "agent", label: "QA agent", sessionId: "s1", since: now, control: true },
        ],
        agentActivity: { sessionId: "s1", summary: "click 640,400", at: now },
      }
      renderPanel()
      const row = screen.getByRole("list", { name: "On this screen now" })
      expect(row).toHaveTextContent("Ana (Laptop)watching")
      expect(row).toHaveTextContent("QA agentcontrolling")
      expect(screen.getByText("click 640,400")).toBeInTheDocument()
    })

    it("pings where the agent's input landed, only on the display on show", () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
      const at = new Date().toISOString()
      events = { mode: "control", presence: [], agentActivity: { sessionId: "s1", summary: "click", at, display: "fake-0", point: { x: 0.5, y: 0.5 } } }
      const { unmount } = renderPanel()
      expect(screen.getByTestId("screen-ping")).toBeInTheDocument()
      unmount()

      events = { mode: "control", presence: [], agentActivity: { sessionId: "s1", summary: "click", at, display: "fake-1", point: { x: 0.5, y: 0.5 } } }
      renderPanel()
      expect(screen.queryByTestId("screen-ping")).toBeNull()
      expect(screen.getByText("click")).toBeInTheDocument()
    })

    it("leaves an old agent action uncaptioned", () => {
      events = { mode: "control", presence: [], agentActivity: { sessionId: "s1", summary: "type hello", at: "2020-01-01T00:00:00Z" } }
      renderPanel()
      expect(screen.queryByText("type hello")).toBeNull()
    })

    it("asks for input permission when control needs it, in the computer's words when it gives them", () => {
      ready({ backend: "macos", permissions: { capture: "granted", input: "denied" } })
      socket = { ...socket, hello: statusOf({ backend: "macos" }) }
      const { rerender } = renderPanel()
      expect(screen.queryByText(/Accessibility permission/)).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      expect(screen.getByText(/Cogpit needs Accessibility permission/)).toBeInTheDocument()

      const reason = "Cogpit was started from Terminal, so macOS gives this permission to Terminal: allow Terminal in Accessibility"
      ready({ backend: "macos", permissions: { capture: "granted", input: "denied" }, reason })
      rerender(
        <DevicePaneProvider value="local">
          <ScreenPanel context={CONTEXT} active closePanel={closePanel} />
        </DevicePaneProvider>,
      )
      expect(screen.getByText(reason)).toBeInTheDocument()
    })

    describe("on a display asleep to save power", () => {
      const asleep = { code: "SCREEN_DISPLAY_ASLEEP" as const, message: "The display fake-0 is switched off to save power.", display: null }

      it.each(["view", "control"] as const)("offers to wake it in %s mode, instead of an error strip", (mode) => {
        ready({ mode })
        socket = { ...socket, frame: null, error: asleep }
        renderPanel()
        expect(screen.getByText("The display is asleep")).toBeInTheDocument()
        expect(screen.getByText(/switched off to save power/)).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Wake display" })).toBeEnabled()
        expect(screen.queryByRole("alert")).toBeNull()
      })

      it("wakes the display on show, then reconnects", async () => {
        localStorage.setItem("screen-panel-display", JSON.stringify("fake-1"))
        socket = { ...socket, error: { ...asleep, display: "fake-1" } }
        api.wakeScreenDisplay.mockResolvedValue({ ok: true, value: undefined })
        renderPanel()
        fireEvent.click(screen.getByRole("button", { name: "Wake display" }))
        await waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1))
        expect(api.wakeScreenDisplay).toHaveBeenCalledWith("local", "fake-1")
        expect(retry).not.toHaveBeenCalled()
      })

      it("offers nothing for another display than the one on show", () => {
        localStorage.setItem("screen-panel-display", JSON.stringify("fake-1"))
        // The core's default before the panel's choice reached it, then a display since switched away from.
        for (const display of [null, "fake-0"]) {
          socket = { ...socket, error: { ...asleep, display } }
          const view = renderPanel()
          expect(screen.queryByRole("button", { name: "Wake display" })).toBeNull()
          expect(screen.queryByRole("alert")).toBeNull()
          view.unmount()
        }
      })

      it("says why the display did not wake, and stays", async () => {
        socket = { ...socket, error: asleep }
        api.wakeScreenDisplay.mockResolvedValue({ ok: false, status: 501, code: "SCREEN_UNSUPPORTED", error: "This desktop cannot turn displays on" })
        renderPanel()
        fireEvent.click(screen.getByRole("button", { name: "Wake display" }))
        expect(await screen.findByRole("alert")).toHaveTextContent("This desktop cannot turn displays on")
        expect(api.wakeScreenDisplay).toHaveBeenCalledWith("local", "fake-0")
        expect(reconnect).not.toHaveBeenCalled()
        expect(screen.getByRole("button", { name: "Wake display" })).toBeEnabled()
      })
    })

    it("shows a socket error above the screen until dismissed", () => {
      socket = { ...socket, error: { code: "SCREEN_LOCKED", message: "The screen is locked", display: null } }
      renderPanel()
      expect(screen.getByRole("alert")).toHaveTextContent("The screen is locked")
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
      expect(screen.queryByRole("alert")).toBeNull()
    })

    it.each([
      ["an earlier connection", { connection: 2, display: "fake-0" }],
      ["another display", { connection: 1, display: "fake-1" }],
    ])("aims no input at a picture from %s", (_label, change) => {
      localStorage.setItem("screen-panel-display", JSON.stringify(change.display))
      socket = { ...socket, connection: change.connection }
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      fireEvent.keyDown(screen.getByRole("application", { name: "Remote screen" }), { key: "a", code: "KeyA" })
      expect(input).not.toHaveBeenCalled()
    })

    it("holds Send keys back until the picture is the chosen display's", () => {
      localStorage.setItem("screen-panel-display", JSON.stringify("fake-1"))
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      expect(screen.getByRole("button", { name: "Send keys" })).toBeDisabled()
    })

    it("pings nothing on a picture of another display than the agent's", () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
      localStorage.setItem("screen-panel-display", JSON.stringify("fake-1"))
      events = { mode: "control", presence: [], agentActivity: { sessionId: "s1", summary: "click", at: new Date().toISOString(), display: "fake-1", point: { x: 0.5, y: 0.5 } } }
      renderPanel()
      expect(screen.queryByTestId("screen-ping")).toBeNull()
    })

    it("pings no input without a display on a picture from an earlier connection", () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
      const agentActivity = { sessionId: "s1", summary: "click", at: new Date().toISOString(), point: { x: 0.5, y: 0.5 } }
      events = { mode: "control", presence: [], agentActivity }
      const { unmount } = renderPanel()
      expect(screen.getByTestId("screen-ping")).toBeInTheDocument()
      unmount()

      socket = { ...socket, connection: 2 }
      renderPanel()
      expect(screen.queryByTestId("screen-ping")).toBeNull()
    })

    it("keeps the last picture mounted under the lost-connection screen", () => {
      const close = vi.fn()
      socket = { ...socket, status: "disconnected", failures: 3, frame: { ...frameOf(), bitmap: { close } as unknown as ImageBitmap } }
      renderPanel()
      expect(screen.getByText("Lost the connection to the screen")).toBeInTheDocument()
      expect(screen.getByRole("img", { name: "Remote screen, view only" })).toBeInTheDocument()
      expect(close).not.toHaveBeenCalled()
    })

    it("sends input at a picture of the chosen display from this connection", () => {
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Control" }))
      fireEvent.keyDown(screen.getByRole("application", { name: "Remote screen" }), { key: "a", code: "KeyA" })
      expect(input).toHaveBeenCalledWith([{ type: "key", code: "KeyA", action: "down" }])
    })

    it("brings the banner and its Stop into full screen", () => {
      events = { mode: "control", presence: [{ kind: "person", label: "Ana", since: new Date().toISOString(), control: true }], agentActivity: null }
      const { container } = renderPanel()
      expect(screen.queryByText("Your screen is being controlled by Ana")).toBeNull()
      Object.defineProperty(document, "fullscreenElement", { value: container.firstChild, configurable: true })
      act(() => { document.dispatchEvent(new Event("fullscreenchange")) })
      expect(screen.getByText("Your screen is being controlled by Ana")).toBeInTheDocument()
      Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true })
    })

    it("closes from its toolbar", () => {
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: "Close screen panel" }))
      expect(closePanel).toHaveBeenCalled()
    })
  })
})
