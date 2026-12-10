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
/** Counts change requests, so a slow write cannot apply over a later change. */
let requests = 0

/**
 * Save "off" so that a restart cannot bring back the consent a person
 * withdrew: the atomic write, else the file rewritten in place (which still
 * works on a full disk), else the file removed, which also reads as off.
 */
async function persistOff(path: string): Promise<void> {
  try {
    await writeOwnerOnlyJson(path, { mode: "off" })
  } catch (error) {
    try {
      await writeFile(path, JSON.stringify({ mode: "off" }), { mode: 0o600 })
    } catch {
      try {
        await unlink(path)
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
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
    if (next === "off") {
      try {
        await persistOff(path)
      } catch (error) {
        unsavedOff = request
        throw error
      }
      unsavedOff = null
      return
    }
    // A raise someone has since changed their mind about is not saved either.
    if (!lowers && request !== requests) return
    try {
      await writeOwnerOnlyJson(path, { mode: next })
    } catch (error) {
      // An earlier write may have left a mode that was never accepted: put back the one in effect.
      await (screenMode() === "off" ? persistOff(path) : writeOwnerOnlyJson(path, { mode: screenMode() })).catch(() => undefined)
      throw error
    }
    unsavedOff = null
    if (lowers || request !== requests) return
    if (screenMode() === "off") generation++
    mode = next
  })
  writes = write.catch(() => undefined)
  return write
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
    await persistOff(path)
    unsavedOff = null
  })
  writes = retry.catch(() => undefined)
  return retry
}

export function __resetScreenSettingsForTest(): void {
  mode = null
  writes = Promise.resolve()
  unsavedOff = null
}
