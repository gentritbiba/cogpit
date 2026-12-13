import { readFileSync } from "node:fs"
import { unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { ScreenMode } from "../../shared/screen/types"
import { writeOwnerOnlyJson } from "../atomicJsonFile"
import { getDataRoot } from "../config"

const MODES: readonly ScreenMode[] = ["off", "view", "control"]

export function isScreenMode(value: unknown): value is ScreenMode {
  return MODES.includes(value as ScreenMode)
}

/**
 * The machine's screen sharing mode, in its own owner-only `<dataDir>/screen.json`
 * rather than `AppConfig`, whose loader and save route rebuild it from field lists.
 */
let mode: ScreenMode | null = null
/** What the file is known to hold. A failed write leaves it as it was, or unreadable, which reads as off. */
let onDisk: ScreenMode = "off"
/** Counts the times sharing was turned on, so a report from an earlier sharing session can be told apart. */
let generation = 0
let writes: Promise<unknown> = Promise.resolve()

function settingsPath(): string {
  return join(getDataRoot(), "screen.json")
}

export function screenMode(): ScreenMode {
  if (mode === null) {
    try {
      const stored = (JSON.parse(readFileSync(settingsPath(), "utf-8")) as { mode?: unknown }).mode
      mode = isScreenMode(stored) ? stored : "off"
    } catch {
      mode = "off"
    }
    onDisk = mode
  }
  return mode
}

/** The sharing session now: it changes each time sharing is turned on. */
export function sharingGeneration(): number {
  screenMode()
  return generation
}

/** Counts change requests, so a slow write cannot apply over a later change. */
let requests = 0
/** Requests whose write has not finished. */
let pending = 0

/**
 * Save a mode in effect so that a restart cannot bring back more than a
 * person allows: the atomic write, else the file rewritten in place (which
 * still works on a full disk), else "off" in place, else the file removed,
 * which reads as off. Each fallback grants no more than the one before.
 */
async function persistAccepted(path: string, accepted: ScreenMode): Promise<void> {
  const attempts: [ScreenMode, () => Promise<unknown>][] = [
    [accepted, () => writeOwnerOnlyJson(path, { mode: accepted })],
    [accepted, () => writeFile(path, JSON.stringify({ mode: accepted }), { mode: 0o600 })],
    ...(accepted === "off" ? [] : [["off", () => writeFile(path, JSON.stringify({ mode: "off" }), { mode: 0o600 })] as [ScreenMode, () => Promise<unknown>]]),
    ["off", () => unlink(path).catch((unlinkError: NodeJS.ErrnoException) => {
      if (unlinkError.code !== "ENOENT") throw unlinkError
    })],
  ]
  let first: unknown
  for (const [written, attempt] of attempts) {
    try {
      await attempt()
      onDisk = written
      return
    } catch (error) {
      first ??= error
    }
  }
  console.error(`[screen] Could not save that screen sharing is ${accepted} (${path}); a restart may bring back the earlier setting:`, first)
  throw first
}

/**
 * Turning sharing off (or down to view) takes effect at once, in memory, and
 * the file follows; turning it on or up takes effect only once saved, and only
 * if nothing was asked since. Writes happen in the order asked.
 */
export function changeScreenMode(next: ScreenMode): Promise<void> {
  const request = ++requests
  pending++
  const current = screenMode()
  const lowers = MODES.indexOf(next) < MODES.indexOf(current)
  if (lowers) mode = next
  const path = settingsPath()
  const write = writes.then(async () => {
    if (lowers || next === "off") return persistAccepted(path, next)
    // A raise someone has since changed their mind about is not saved either.
    if (request !== requests) return
    try {
      await writeOwnerOnlyJson(path, { mode: next })
    } catch (error) {
      // An earlier write may have left a mode that was never accepted: put back the one in effect.
      await persistAccepted(path, screenMode()).catch(() => undefined)
      throw error
    }
    onDisk = next
    if (request !== requests) return
    if (screenMode() === "off") generation++
    mode = next
  }).finally(() => pending--)
  writes = write.catch(() => undefined)
  return write
}

/**
 * The mode in effect when the file may hold more than it (saving it failed),
 * so a restart could bring back more than a person allows; null otherwise.
 */
export function unsavedScreenSetting(): ScreenMode | null {
  const live = screenMode()
  return MODES.indexOf(onDisk) > MODES.indexOf(live) ? live : null
}

/**
 * Sharing is off but the file may still hold more: save it again, so a
 * restart does not bring it back. Not a change of its own, and skipped while
 * any change is still being saved, or once anything newer was asked.
 */
export function retryUnsavedRevocation(): Promise<void> | null {
  if (screenMode() !== "off" || onDisk === "off" || pending > 0) return null
  const path = settingsPath()
  const asked = requests
  const retry = writes.then(async () => {
    if (asked !== requests || onDisk === "off") return
    await persistAccepted(path, "off")
  })
  writes = retry.catch(() => undefined)
  return retry
}

export function __resetScreenSettingsForTest(): void {
  mode = null
  onDisk = "off"
  writes = Promise.resolve()
  pending = 0
}
