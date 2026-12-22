#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "esbuild"

const manifest = JSON.parse(readFileSync("package.json", "utf8"))
assert.equal(manifest.name, "cogpit")
assert.deepEqual(manifest.bin, { cogpit: "dist/cli.js" })
assert.equal(manifest.engines.node, ">=22.16")
assert.ok(manifest.dependencies.express)

// esbuild leaves every package external, so each one the bundle imports has
// to be declared here — on a machine with nothing else installed, `npx cogpit`
// resolves them from this manifest alone.
const { metafile } = await build({
  entryPoints: ["dist/cli.js"],
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  write: false,
  metafile: true,
})
const externals = new Set(
  Object.values(metafile.outputs).flatMap((output) => output.imports)
    .filter((entry) => entry.external && !entry.path.startsWith("node:"))
    .map((entry) => entry.path.split("/").slice(0, entry.path.startsWith("@") ? 2 : 1).join("/")),
)
for (const name of externals) {
  assert.ok(manifest.dependencies[name], `dist/cli.js imports ${name} but package.json does not declare it`)
}

// The bundle is built and tested against the app's own dependencies, so it
// asks for exactly those. A looser range lets npm keep an older copy it finds
// installed, as npx does in the folder it reuses for cogpit@latest.
const app = JSON.parse(readFileSync("../../package.json", "utf8"))
const appSpecs = { ...app.devDependencies, ...app.dependencies }
for (const [name, spec] of Object.entries(manifest.dependencies)) {
  assert.equal(spec, appSpecs[name], `package.json asks for ${name}@${spec}, but the app builds with ${appSpecs[name]}`)
}

const help = spawnSync(process.execPath, ["dist/cli.js", "--help"], { encoding: "utf8" })
assert.equal(help.status, 0, help.stderr)
assert.match(help.stdout, /cogpit \[options\]/i)
assert.match(help.stdout, /cogpit preview <session-id>/i)
assert.match(help.stdout, /installed and signed in/)
assert.match(readFileSync("dist/cli.js", "utf8"), /https:\/\/nodejs\.org/)

const pack = spawnSync("npm", ["pack", "--json", "--dry-run"], { encoding: "utf8" })
assert.equal(pack.status, 0, pack.stderr)
const packResult = JSON.parse(pack.stdout)[0]
const files = packResult.files
assert.ok(files.some((file) => file.path === "dist/cli.js"))
assert.ok(files.some((file) => file.path === "dist/cli-runtime.js"))
assert.ok(files.some((file) => file.path === "dist/instance-worker.js"))
assert.ok(files.some((file) => file.path === "dist/memory-indexer.js"))
assert.ok(files.some((file) => file.path === "dist/web/index.html"))
const pageHtml = readFileSync("dist/web/index.html", "utf8")
assert.match(pageHtml, /<script src="\/theme-bootstrap\.js"><\/script>\s*<\/head>/)
const pageScripts = [...pageHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)]
assert.ok(pageScripts.length > 0, "the web app must include its bundled startup code")
for (const [, src] of pageScripts) {
  assert.ok(files.some((file) => file.path === `dist/web/${src.replace(/^\//, "")}`), `Missing startup asset: ${src}`)
}
assert.ok(files.some((file) => file.path.startsWith("dist/web/assets/")))
// The Rust core ships prebuilt: this platform's always, every target's in a release.
const corePath = (platform) => `dist/core/${platform}/cogpit-core${platform.startsWith("win32") ? ".exe" : ""}`
const coreTargets = process.env.COGPIT_CORE_DIST
  ? ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]
  : [`${process.platform}-${process.arch}`]
for (const platform of coreTargets) {
  const core = files.find((file) => file.path === corePath(platform))
  assert.ok(core, `Missing the Rust core for ${platform}`)
  if (process.platform !== "win32") assert.equal(core.mode, 0o755)
}
assert.ok(existsSync(corePath(`${process.platform}-${process.arch}`)))
assert.ok(files.some((file) => file.path === "LICENSE"))
assert.ok(files.some((file) => file.path === "dist/NOTICE"), "the core's NOTICE must ship with it")
assert.equal(files.find((file) => file.path === "dist/cli.js")?.mode, 0o755)
assert.equal(files.some((file) => file.path.includes("src/")), false)
assert.ok(packResult.unpackedSize > 1_000_000, "the compiled web app should be packaged")

const dataDir = mkdtempSync(join(tmpdir(), "cogpit-npx-contract-"))
const child = spawn(
  process.execPath,
  ["dist/cli.js", "--no-open", "--data-dir", dataDir],
  {
    stdio: ["ignore", "pipe", "pipe"],
    // No checkout build to fall back on: the server has to start on the core the package ships.
    env: { ...process.env, COGPIT_CORE_BIN: "", CARGO_TARGET_DIR: join(dataDir, "no-target") },
  },
)

let stdout = ""
let stderr = ""
child.stdout.setEncoding("utf8")
child.stderr.setEncoding("utf8")
child.stdout.on("data", (chunk) => { stdout += chunk })
child.stderr.on("data", (chunk) => { stderr += chunk })

async function waitForUrl() {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 15_000) {
    const match = stdout.match(/Cogpit is running at (http:\/\/127\.0\.0\.1:\d+\/)/)
    if (match) return match[1]
    if (child.exitCode !== null) {
      throw new Error(`Cogpit exited before startup (${child.exitCode}): ${stderr}`)
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
  }
  throw new Error(`Timed out waiting for Cogpit startup. stdout=${stdout} stderr=${stderr}`)
}

try {
  const url = await waitForUrl()
  const hello = await fetch(new URL("/api/hello", url))
  assert.equal(hello.status, 200)
  const identity = await hello.json()
  assert.equal(identity.app, "cogpit")
  assert.equal(identity.mode, "standalone")
  assert.equal(identity.version, manifest.version)

  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<div id="root"><\/div>/)

  // The orchestration database opens on start, which is when Node would warn.
  assert.match(stdout, /Agent CLIs on this computer:/)
  assert.doesNotMatch(stderr, /ExperimentalWarning/)

  child.kill("SIGINT")
  const exitCode = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("Cogpit did not stop after SIGINT.")), 10_000)
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolvePromise(code)
    })
  })
  assert.equal(exitCode, 0, stderr)
} finally {
  if (child.exitCode === null) child.kill("SIGKILL")
  rmSync(dataDir, { recursive: true, force: true })
}

console.log("Verified install-free Cogpit package contract")
