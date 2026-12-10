import { readFileSync } from "node:fs"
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

/**
 * Change the mode at once, in memory, so turning sharing off takes effect even
 * if the file cannot be written; the file follows, written in order.
 */
export function changeScreenMode(next: ScreenMode): Promise<void> {
  if (screenMode() === "off" && next !== "off") generation++
  mode = next
  const write = writes.then(() => writeOwnerOnlyJson(settingsPath(), { mode: next })).then(() => undefined)
  writes = write.catch(() => undefined)
  return write
}

export function __resetScreenSettingsForTest(): void {
  mode = null
  writes = Promise.resolve()
}
