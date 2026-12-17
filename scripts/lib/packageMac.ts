import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { localBuilderConfig, verifySignature } from "./localSigning.ts"

/** Packs and signs the app, checks who signed it, then builds the DMG from that same bundle. */
export function packageMac(root: string, identity: string, electronBuilder: (args: string[]) => void, verify = verifySignature): void {
  const output = join(root, "release")
  const app = join(output, process.arch === "arm64" ? "mac-arm64" : "mac", "Cogpit.app")
  const directory = mkdtempSync(join(tmpdir(), "cogpit-package-"))
  try {
    const config = join(directory, "builder.json")
    writeFileSync(config, JSON.stringify({ ...localBuilderConfig(root, identity), directories: { output } }))
    rmSync(app, { recursive: true, force: true })
    const options = [`--${process.arch}`, "--publish", "never", "--config", config]
    electronBuilder(["--dir", "--mac", ...options])
    verify(app, identity)
    electronBuilder(["--mac", "dmg", ...options, "--prepackaged", app])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
