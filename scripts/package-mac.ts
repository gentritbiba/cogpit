import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { localSigningIdentity } from "./lib/localSigning.ts"
import { packageMac } from "./lib/packageMac.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
try {
  packageMac(root, localSigningIdentity(), (args) => {
    const result = Bun.spawnSync([join(root, "node_modules/.bin/electron-builder"), ...args], { cwd: root, stdout: "inherit", stderr: "inherit" })
    if (result.exitCode !== 0) throw new Error(`electron-builder failed (${result.exitCode}).`)
  })
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
