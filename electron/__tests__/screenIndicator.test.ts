// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ScreenHostState, ScreenPresence } from "../../shared/screen/types"

interface FakeWindow {
  options: Record<string, unknown>
  loaded: string[]
  destroyed: boolean
  handlers: Record<string, (...args: unknown[]) => void>
  navigate: (url: string) => { prevented: boolean }
  setAlwaysOnTop: ReturnType<typeof vi.fn>
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>
  showInactive: ReturnType<typeof vi.fn>
}

interface FakeTray {
  icon: unknown
  tooltip: string
  menu: Array<{ label?: string; enabled?: boolean; type?: string; click?: () => void }>
  destroyed: boolean
}

const windows: FakeWindow[] = []
const trays: FakeTray[] = []
const notifications: Array<{ title: string; body: string }> = []

vi.mock("electron", () => ({
  BrowserWindow: class {
    options: Record<string, unknown>
    loaded: string[] = []
    destroyed = false
    handlers: Record<string, (...args: unknown[]) => void> = {}
    navigateHandler: ((event: { preventDefault: () => void }, url: string) => void) | null = null
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    showInactive = vi.fn()
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: (event: string, handler: (event: { preventDefault: () => void }, url: string) => void) => {
        if (event === "will-navigate") this.navigateHandler = handler
      },
    }
    constructor(options: Record<string, unknown>) {
      this.options = options
      windows.push(this as unknown as FakeWindow)
    }
    navigate(url: string) {
      const event = { prevented: false, preventDefault() { this.prevented = true } }
      this.navigateHandler?.(event, url)
      return event
    }
    once(event: string, handler: () => void) { this.handlers[event] = handler }
    on(event: string, handler: () => void) { this.handlers[event] = handler }
    loadURL(url: string) { this.loaded.push(url); return Promise.resolve() }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true }
  },
  Tray: class {
    tooltip = ""
    menu: FakeTray["menu"] = []
    destroyed = false
    constructor(readonly icon: unknown) { trays.push(this as unknown as FakeTray) }
    setToolTip(text: string) { this.tooltip = text }
    setContextMenu(menu: FakeTray["menu"]) { this.menu = menu }
    destroy() { this.destroyed = true }
  },
  Menu: { buildFromTemplate: (template: unknown) => template },
  Notification: class {
    static isSupported = () => true
    constructor(readonly options: { title: string; body: string }) {}
    show() { notifications.push(this.options) }
  },
  nativeImage: { createFromPath: (path: string) => ({ path, resize: (size: unknown) => ({ path, size }) }) },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 100, y: 30, width: 1920, height: 1050 } }) },
}))

const { createScreenIndicator, STOP_URL } = await import("../screenIndicator")

const SINCE = "2026-12-10T10:00:00Z"
const WATCHER: ScreenPresence = { kind: "person", label: "Ana", device: "Laptop", since: SINCE, control: false }
const AGENT: ScreenPresence = { kind: "agent", label: "QA agent", sessionId: "s1", since: SINCE, control: true }

function stateWith(...presence: ScreenPresence[]): ScreenHostState {
  return { mode: "control", presence, agentActivity: null }
}

function page(url: string): string {
  return decodeURIComponent(url.slice(url.indexOf(",") + 1))
}

describe("screen indicator", () => {
  beforeEach(() => {
    windows.length = 0
    trays.length = 0
    notifications.length = 0
  })

  describe.each(["darwin", "win32"] as const)("on %s", (platform) => {
    it("floats a small window that never takes focus while someone is on the screen", () => {
      const stop = vi.fn()
      const indicator = createScreenIndicator({ platform, iconPath: "/icon.png", stop })
      indicator.update(stateWith())
      expect(windows).toHaveLength(0)

      indicator.update(stateWith(WATCHER))
      const [win] = windows
      expect(win.options).toMatchObject({ alwaysOnTop: true, focusable: false, acceptFirstMouse: true, frame: false, skipTaskbar: true, show: false })
      expect(win.options).toMatchObject({ x: 100 + Math.round((1920 - 460) / 2), y: 38 })
      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, "screen-saver")
      expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0)
      expect(page(win.loaded[0])).toContain("Your screen is being watched by Ana (Laptop)")

      win.handlers["ready-to-show"]()
      expect(win.showInactive).toHaveBeenCalled()

      indicator.update(stateWith(WATCHER, AGENT))
      expect(windows).toHaveLength(1)
      expect(page(win.loaded[1])).toContain("controlled by QA agent and watched by Ana (Laptop)")

      indicator.update(stateWith())
      expect(win.destroyed).toBe(true)
    })

    it("stops on the Stop link and goes nowhere else", () => {
      const stop = vi.fn()
      const indicator = createScreenIndicator({ platform, iconPath: "/icon.png", stop })
      indicator.update(stateWith(AGENT))
      const [win] = windows

      expect(win.navigate("https://example.test/").prevented).toBe(true)
      expect(stop).not.toHaveBeenCalled()
      expect(win.navigate(STOP_URL).prevented).toBe(true)
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it("escapes the names it shows", () => {
      const indicator = createScreenIndicator({ platform, iconPath: "/icon.png", stop: vi.fn() })
      indicator.update(stateWith({ ...WATCHER, label: "<img src=x onerror=alert(1)>" }))
      expect(page(windows[0].loaded[0])).not.toContain("<img")
    })
  })

  describe("on linux", () => {
    it("puts a tray icon with Stop up instead of a window, and notifies once it starts", () => {
      const stop = vi.fn()
      const indicator = createScreenIndicator({ platform: "linux", iconPath: "/renderer/apple-touch-icon.png", stop })

      indicator.update(stateWith(WATCHER))

      expect(windows).toHaveLength(0)
      const [tray] = trays
      expect(tray.icon).toEqual({ path: "/renderer/apple-touch-icon.png", size: { width: 22, height: 22 } })
      expect(tray.tooltip).toBe("Your screen is being watched by Ana (Laptop)")
      expect(tray.menu[0]).toMatchObject({ label: "Your screen is being watched by Ana (Laptop)", enabled: false })
      tray.menu.find((item) => item.label === "Stop screen sharing")?.click?.()
      expect(stop).toHaveBeenCalled()
      expect(notifications).toHaveLength(1)
    })

    it("notifies again only when watching turns into control", () => {
      const indicator = createScreenIndicator({ platform: "linux", iconPath: "/icon.png", stop: vi.fn() })
      indicator.update(stateWith(WATCHER))
      indicator.update(stateWith(WATCHER))
      indicator.update(stateWith(WATCHER, AGENT))
      indicator.update(stateWith(WATCHER, AGENT))
      expect(trays).toHaveLength(1)
      expect(notifications.map((notification) => notification.body)).toEqual([
        "Your screen is being watched by Ana (Laptop). Stop it from the Cogpit tray icon.",
        "Your screen is being controlled by QA agent and watched by Ana (Laptop). Stop it from the Cogpit tray icon.",
      ])
    })

    it("takes the tray icon down when nobody is left, and back up for the next one", () => {
      const indicator = createScreenIndicator({ platform: "linux", iconPath: "/icon.png", stop: vi.fn() })
      indicator.update(stateWith(AGENT))
      indicator.update(stateWith())
      expect(trays[0].destroyed).toBe(true)
      indicator.update(stateWith(AGENT))
      expect(trays).toHaveLength(2)
      expect(notifications).toHaveLength(2)
      indicator.dispose()
      expect(trays[1].destroyed).toBe(true)
    })
  })
})
