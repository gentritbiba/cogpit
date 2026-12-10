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

export async function saveScreenMode(next: ScreenMode): Promise<void> {
  await writeOwnerOnlyJson(settingsPath(), { mode: next })
  mode = next
}

export function __resetScreenSettingsForTest(): void {
  mode = null
}
