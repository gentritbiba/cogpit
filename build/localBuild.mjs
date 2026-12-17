// electron-builder afterPack hook for local builds (`electron:update`, `electron:package`): marks the
// bundle as a local build before it is signed, so the signature covers it.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import requireCore from "./requireCore.mjs"

export default function localBuild(context) {
  requireCore(context)
  const { appOutDir, packager } = context
  writeFileSync(
    join(packager.getResourcesDir(appOutDir), "local-build.json"),
    JSON.stringify({ version: packager.appInfo.version, builtAt: new Date().toISOString(), source: packager.projectDir }, null, 2),
  )
}
