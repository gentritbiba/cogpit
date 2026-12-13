import type { ScreenPermissionKind } from "./types"

/**
 * The macOS System Settings panes that grant each screen permission. The
 * renderer opens them on the Mac it runs on; the desktop app lets these and
 * no other non-web URLs out to the OS.
 */
export const MAC_PRIVACY_PANES: Record<ScreenPermissionKind, string> = {
  capture: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  input: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
}

export function isMacPrivacyPane(url: string): boolean {
  return Object.values(MAC_PRIVACY_PANES).includes(url)
}
