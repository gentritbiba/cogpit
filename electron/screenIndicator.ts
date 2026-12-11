import { BrowserWindow, Menu, Notification, Tray, nativeImage, screen } from "electron"
import { presenceSentence } from "../shared/screen/presence"
import type { ScreenHostState } from "../shared/screen/types"

/**
 * Tells the person at this computer that someone sees or drives its screen,
 * with a Stop that works with no Cogpit window open. macOS and Windows get a
 * small always-on-top window; Linux gets a tray icon and a notification,
 * because Wayland has no always-on-top and a tiling compositor would tile a
 * window into the user's layout.
 */

export interface ScreenIndicator {
  update: (state: ScreenHostState) => void
  /** Take it down; the next update with someone on the screen puts it back. */
  dispose: () => void
}

export interface ScreenIndicatorOptions {
  platform: NodeJS.Platform
  /** A PNG the tray shows. */
  iconPath: string
  /** Turn sharing off and drop everyone. */
  stop: () => void
}

/** The indicator window's Stop link; never loaded, only intercepted. */
export const STOP_URL = "https://screen-indicator.cogpit.invalid/stop"
const TRAY_ICON_SIZE = 22
const WINDOW_WIDTH = 460
const WINDOW_HEIGHT = 44
const WINDOW_MARGIN = 8

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function indicatorPage(sentence: string, controlled: boolean): string {
  const accent = controlled ? "#f59e0b" : "#a1a1aa"
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;background:transparent;font:12px system-ui,-apple-system,"Segoe UI",sans-serif;color:#fafafa;-webkit-user-select:none;user-select:none}
body{display:flex;align-items:center;justify-content:center;-webkit-app-region:drag}
.pill{display:flex;align-items:center;gap:8px;max-width:100%;box-sizing:border-box;padding:4px 4px 4px 12px;border-radius:999px;background:#18181b;border:1px solid ${accent}}
.dot{width:8px;height:8px;border-radius:50%;background:${accent};flex:none}
.text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
a{-webkit-app-region:no-drag;flex:none;color:#fff;background:#dc2626;border-radius:999px;padding:4px 12px;text-decoration:none;font-weight:600}
</style></head><body><div class="pill" role="status"><span class="dot"></span><span class="text">${escapeHtml(sentence)}</span><a href="${STOP_URL}">Stop</a></div></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function windowIndicator(stop: () => void, platform: NodeJS.Platform): ScreenIndicator {
  let win: BrowserWindow | null = null

  function open(): BrowserWindow {
    const area = screen.getPrimaryDisplay().workArea
    const created = new BrowserWindow({
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
      x: area.x + Math.round((area.width - WINDOW_WIDTH) / 2),
      y: area.y + WINDOW_MARGIN,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Clicking Stop must not take focus from whatever is being driven,
      // and on macOS the first click on a window that never becomes active must still reach it.
      focusable: false,
      acceptFirstMouse: true,
      show: false,
      title: "Cogpit screen sharing",
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    created.setAlwaysOnTop(true, "screen-saver")
    if (platform === "darwin") created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    created.webContents.on("will-navigate", (event, url) => {
      event.preventDefault()
      if (url === STOP_URL) stop()
    })
    created.once("ready-to-show", () => created.showInactive())
    created.on("closed", () => {
      if (win === created) win = null
    })
    return created
  }

  function close(): void {
    const current = win
    win = null
    if (current && !current.isDestroyed()) current.destroy()
  }

  return {
    update(state) {
      if (state.presence.length === 0) {
        close()
        return
      }
      if (!win || win.isDestroyed()) win = open()
      const controlled = state.presence.some((entry) => entry.control)
      void win.loadURL(indicatorPage(presenceSentence(state.presence), controlled)).catch(() => {})
    },
    dispose: close,
  }
}

function trayIndicator(stop: () => void, iconPath: string): ScreenIndicator {
  let tray: Tray | null = null
  let shown: string | null = null
  let controlled = false

  function notify(body: string): void {
    try {
      if (!Notification.isSupported()) return
      new Notification({ title: "Cogpit screen sharing", body: `${body}. Stop it from the Cogpit tray icon.` }).show()
    } catch (err) {
      console.error("[main] Failed to show the screen sharing notification:", err)
    }
  }

  function close(): void {
    tray?.destroy()
    tray = null
    shown = null
    controlled = false
  }

  return {
    update(state) {
      if (state.presence.length === 0) {
        close()
        return
      }
      const sentence = presenceSentence(state.presence)
      const nowControlled = state.presence.some((entry) => entry.control)
      tray ??= new Tray(nativeImage.createFromPath(iconPath).resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE }))
      tray.setToolTip(sentence)
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: sentence, enabled: false },
        { type: "separator" },
        { label: "Stop screen sharing", click: stop },
      ]))
      // Once when it starts, and again when watching turns into control.
      if (shown === null || (nowControlled && !controlled)) notify(sentence)
      shown = sentence
      controlled = nowControlled
    },
    dispose: close,
  }
}

export function createScreenIndicator({ platform, iconPath, stop }: ScreenIndicatorOptions): ScreenIndicator {
  return platform === "linux" ? trayIndicator(stop, iconPath) : windowIndicator(stop, platform)
}
