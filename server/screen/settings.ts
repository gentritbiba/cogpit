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
  }
  return mode
}

/** The sharing session now: it changes each time sharing is turned on. */
export function sharingGeneration(): number {
  screenMode()
  return generation
}

/** The request whose "off" failed to save every way it was tried, until a later save lands. */
let unsavedOff: number | null = null
/** A step down (or off) in effect that could not be saved, until a later save lands. */
let unsavedLowering: ScreenMode | null = null
/** Counts change requests, so a slow write cannot apply over a later change. */
let requests = 0

/**
 * Save a mode in effect so that a restart cannot bring back more than a
 * person allows: the atomic write, else the file rewritten in place (which
 * still works on a full disk), else "off" in place, else the file removed,
 * which reads as off. Each fallback grants no more than the one before.
 */
async function persistAccepted(path: string, accepted: ScreenMode): Promise<void> {
  try {
    await writeOwnerOnlyJson(path, { mode: accepted })
    return
  } catch (error) {
    const fallbacks = [
      () => writeFile(path, JSON.stringify({ mode: accepted }), { mode: 0o600 }),
      ...(accepted === "off" ? [] : [() => writeFile(path, JSON.stringify({ mode: "off" }), { mode: 0o600 })]),
      () => unlink(path).catch((unlinkError: NodeJS.ErrnoException) => {
        if (unlinkError.code !== "ENOENT") throw unlinkError
      }),
    ]
    for (const fallback of fallbacks) {
      try {
        await fallback()
        return
      } catch {
        // Try the next, more cautious, way.
      }
    }
    throw error
  }
}

/**
 * Turning sharing off (or down to view) takes effect at once, in memory, and
 * the file follows; turning it on or up takes effect only once saved, and only
 * if nothing was asked since. Writes happen in the order asked.
 */
export function changeScreenMode(next: ScreenMode): Promise<void> {
  const request = ++requests
  const current = screenMode()
  const lowers = MODES.indexOf(next) < MODES.indexOf(current)
  if (lowers) mode = next
  const path = settingsPath()
  const write = writes.then(async () => {
    if (lowers || next === "off") {
      try {
        await persistAccepted(path, next)
      } catch (error) {
        if (next === "off") unsavedOff = request
        unsavedLowering = next
        console.error(`[screen] Could not save that screen sharing is ${next} (${path}); a restart may bring back the earlier setting:`, error)
        throw error
      }
      saved()
      return
    }
    // A raise someone has since changed their mind about is not saved either.
    if (request !== requests) return
    try {
      await writeOwnerOnlyJson(path, { mode: next })
    } catch (error) {
      // An earlier write may have left a mode that was never accepted: put back the one in effect.
      await persistAccepted(path, screenMode()).catch(() => undefined)
      throw error
    }
    saved()
    if (request !== requests) return
    if (screenMode() === "off") generation++
    mode = next
  })
  writes = write.catch(() => undefined)
  return write
}

function saved(): void {
  unsavedOff = null
  unsavedLowering = null
}

/** The mode in effect when saving it failed and no save has landed since; null when the file matches. */
export function unsavedScreenSetting(): ScreenMode | null {
  return unsavedLowering
}

/**
 * Sharing is off but saving that failed: save it again, so a restart does not
 * bring it back. Not a change of its own, and skipped once anything newer was asked.
 */
export function retryUnsavedRevocation(): Promise<void> | null {
  if (screenMode() !== "off" || unsavedOff === null || unsavedOff !== requests) return null
  const path = settingsPath()
  const retry = writes.then(async () => {
    if (unsavedOff !== requests) return
    try {
      await persistAccepted(path, "off")
    } catch (error) {
      console.error(`[screen] Still could not save that screen sharing is off (${path}):`, error)
      throw error
    }
    saved()
  })
  writes = retry.catch(() => undefined)
  return retry
}

export function __resetScreenSettingsForTest(): void {
  mode = null
  writes = Promise.resolve()
  unsavedOff = null
  unsavedLowering = null
}
