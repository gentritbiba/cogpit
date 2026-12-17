// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireUpdate, appProcessIds, applyWhenClosed, installApp, readJob, resolveAppPath, updateDirectory, validateApp, validateUpdate, writeJob, type LocalUpdateJob } from "../../scripts/lib/localUpdate.ts"

let root: string
let job: LocalUpdateJob

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cogpit-local-update-test-")))
  const appPath = join(root, "Cogpit.app")
  const directory = acquireUpdate(appPath)
  job = { format: 1, appPath, stagedApp: join(directory, "build/mac/Cogpit.app"), identity: "A".repeat(40), pid: process.pid, status: "building", relaunch: false }
  writeJob(job)
  mkdirSync(appPath)
  writeFileSync(join(appPath, "old-only"), "old")
  mkdirSync(job.stagedApp, { recursive: true })
  writeFileSync(join(job.stagedApp, "new-only"), "new")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("local update process detection", () => {
  it("includes the app and its helpers without matching other installations or command arguments", () => {
    const app = "/Users/me/Applications with spaces/Cogpit.app"
    const listing = `
      10 ${app}/Contents/MacOS/Cogpit
      11 ${app}/Contents/Frameworks/Cogpit Helper.app/Contents/MacOS/Cogpit Helper
      12 ${app}.backup/Contents/MacOS/Cogpit
      13 /Applications/Cogpit.app/Contents/MacOS/Cogpit
      14 /bin/echo ${app}/Contents/MacOS/Cogpit
      15 /usr/bin/open
    `
    expect(appProcessIds(app, listing)).toEqual([10, 11])
  })

  it("requires an explicit Cogpit application destination", () => {
    expect(resolveAppPath(job.appPath)).toBe(job.appPath)
    expect(() => resolveAppPath(join(root, "Other.app"))).toThrow("Cogpit.app")
  })
})

describe("local update ownership", () => {
  it("rejects concurrent builds and preserves the queued app", () => {
    expect(() => acquireUpdate(job.appPath, () => true)).toThrow("already building")
    expect(existsSync(job.stagedApp)).toBe(true)
  })

  it("cleans up a dead builder's files on the next attempt", () => {
    acquireUpdate(job.appPath, () => false)
    expect(existsSync(job.stagedApp)).toBe(false)
    expect(readFileSync(join(job.appPath, "old-only"), "utf8")).toBe("old")
  })

  it("recovers an interrupted swap before starting another build", () => {
    renameSync(job.appPath, join(updateDirectory(job.appPath), "previous.app"))
    acquireUpdate(job.appPath, () => false)
    expect(readFileSync(join(job.appPath, "old-only"), "utf8")).toBe("old")
  })

  it("preserves both copies when the previous install's outcome is uncertain", () => {
    const backup = join(updateDirectory(job.appPath), "previous.app")
    mkdirSync(backup)
    expect(() => acquireUpdate(job.appPath, () => false)).toThrow("Both copies have been preserved")
    expect(existsSync(backup)).toBe(true)
    expect(existsSync(job.appPath)).toBe(true)
  })

  it("does not erase unrecognized or corrupt lock directories", () => {
    writeFileSync(join(updateDirectory(job.appPath), "job.json"), "{}")
    expect(() => acquireUpdate(job.appPath, () => false)).toThrow("Unrecognized update state")
    expect(existsSync(job.stagedApp)).toBe(true)
  })

  it("rejects a staged path that escapes the build directory", () => {
    writeJob({ ...job, stagedApp: join(root, "unrelated.app") })
    expect(() => readJob(job.appPath)).toThrow("Unrecognized update state")
  })
})

describe("jobs from before the signer was recorded", () => {
  const writeLegacyJob = () => {
    const { identity: _identity, ...legacy } = job
    writeFileSync(join(updateDirectory(job.appPath), "job.json"), JSON.stringify(legacy))
  }

  it("are never installed", () => {
    writeLegacyJob()
    expect(() => readJob(job.appPath)).toThrow("no verified signer")
  })

  it("still recover an interrupted swap and clean up after a dead builder", () => {
    writeLegacyJob()
    renameSync(job.appPath, join(updateDirectory(job.appPath), "previous.app"))
    acquireUpdate(job.appPath, () => false)
    expect(readFileSync(join(job.appPath, "old-only"), "utf8")).toBe("old")
    expect(existsSync(job.stagedApp)).toBe(false)
  })

  it("still block a new build while their installer runs", () => {
    writeLegacyJob()
    expect(() => acquireUpdate(job.appPath, () => true)).toThrow("already building")
  })
})

describe("local app replacement", () => {
  it("replaces the entire bundle and removes obsolete files and the temporary backup", () => {
    installApp(job)
    expect(readFileSync(join(job.appPath, "new-only"), "utf8")).toBe("new")
    expect(existsSync(join(job.appPath, "old-only"))).toBe(false)
    expect(existsSync(join(updateDirectory(job.appPath), "previous.app"))).toBe(false)
  })

  it("restores the installed app if moving the new bundle fails", () => {
    const rename = vi.fn<typeof renameSync>((from, to) => {
      if (from === job.stagedApp) throw new Error("disk failure")
      renameSync(from, to)
    })
    expect(() => installApp(job, { rename })).toThrow("disk failure")
    expect(readFileSync(join(job.appPath, "old-only"), "utf8")).toBe("old")
    expect(existsSync(job.stagedApp)).toBe(true)
  })

  it("restores the old bundle if macOS rejects the relaunch", () => {
    expect(() => installApp({ ...job, relaunch: true }, { launch: () => { throw new Error("launch failed") } })).toThrow("launch failed")
    expect(readFileSync(join(job.appPath, "old-only"), "utf8")).toBe("old")
    expect(readFileSync(join(job.stagedApp, "new-only"), "utf8")).toBe("new")
  })

  it("does not launch an app that was closed", () => {
    const launch = vi.fn()
    installApp(job, { launch })
    expect(launch).not.toHaveBeenCalled()
  })

  it("supports a first installation", () => {
    rmSync(job.appPath, { recursive: true })
    installApp(job)
    expect(existsSync(join(job.appPath, "new-only"))).toBe(true)
  })
})

describe("waiting for a safe install", () => {
  const checks = { validateStaged: () => "2.6.6", validateInstalled: () => "2.6.5", verifySigning: () => {} }

  it("waits for the app and remaining helpers before replacing any files", async () => {
    const processes = vi.fn().mockReturnValueOnce([10, 11]).mockReturnValueOnce([11]).mockReturnValue([])
    const wait = vi.fn(async () => {
      expect(existsSync(join(job.appPath, "old-only"))).toBe(true)
      expect(readJob(job.appPath).status).toBe("waiting")
    })
    await applyWhenClosed(job, { processes, wait, ...checks })
    expect(wait).toHaveBeenCalledTimes(2)
    expect(existsSync(join(job.appPath, "new-only"))).toBe(true)
  })

  it("keeps waiting if the app reopens during bundle validation", async () => {
    const processes = vi.fn().mockReturnValueOnce([]).mockReturnValueOnce([20]).mockReturnValueOnce([20]).mockReturnValue([])
    const wait = vi.fn(async () => {})
    await applyWhenClosed(job, { processes, wait, ...checks })
    expect(wait).toHaveBeenCalledTimes(1)
    expect(existsSync(join(job.appPath, "new-only"))).toBe(true)
  })

  it("does not treat process lookup failure as proof that the app is closed", async () => {
    await expect(applyWhenClosed(job, { processes: () => { throw new Error("ps failed") } })).rejects.toThrow("ps failed")
    expect(existsSync(join(job.appPath, "old-only"))).toBe(true)
  })

  it("leaves the installed app intact when validation fails", async () => {
    await expect(applyWhenClosed(job, { processes: () => [], validateStaged: () => { throw new Error("bad bundle") } })).rejects.toThrow("bad bundle")
    expect(existsSync(join(job.appPath, "old-only"))).toBe(true)
  })

  it("holds the new build to the update rules and the installed one to any Cogpit's", async () => {
    const validateStaged = vi.fn(() => "3.7.0")
    const validateInstalled = vi.fn(() => "3.6.1")
    await applyWhenClosed(job, { processes: () => [], validateStaged, validateInstalled, verifySigning: () => {} })
    expect(validateStaged).toHaveBeenCalledWith(job.stagedApp)
    expect(validateInstalled).toHaveBeenCalledWith(job.appPath)
  })

  it("checks the signature again once the app has quit, against the identity the build was checked for", async () => {
    const processes = vi.fn().mockReturnValueOnce([10]).mockReturnValue([])
    const verifySigning = vi.fn()
    const wait = vi.fn(async () => expect(verifySigning).not.toHaveBeenCalled())
    await applyWhenClosed(job, { ...checks, processes, wait, verifySigning })
    expect(verifySigning).toHaveBeenCalledWith(job.appPath, job.stagedApp, job.identity)
  })

  it("leaves the installed app intact when the signature no longer matches", async () => {
    const verifySigning = () => { throw new Error("Refusing to replace Cogpit") }
    await expect(applyWhenClosed(job, { ...checks, processes: () => [], verifySigning })).rejects.toThrow("Refusing to replace Cogpit")
    expect(existsSync(join(job.appPath, "old-only"))).toBe(true)
    expect(existsSync(job.stagedApp)).toBe(true)
  })

  it("keeps the expected signer in the job the installer reads back", () => {
    expect(readJob(job.appPath).identity).toBe(job.identity)
  })

})

describe.skipIf(process.platform !== "darwin")("bundle validation on macOS", () => {
  const plist = (id: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>Cogpit</string><key>CFBundleShortVersionString</key><string>2.6.6</string></dict></plist>`
  let contents: string

  beforeEach(() => {
    contents = join(job.stagedApp, "Contents")
    mkdirSync(join(contents, "MacOS"), { recursive: true })
    mkdirSync(join(contents, "Resources"))
    writeFileSync(join(contents, "MacOS/Cogpit"), "fixture", { mode: 0o755 })
    writeFileSync(join(contents, "Resources/app.asar"), "fixture")
    writeFileSync(join(contents, "Info.plist"), plist("com.cogpit.app"))
  })

  it("checks the bundle identity, executable and archive", () => {
    expect(validateApp(job.stagedApp)).toBe("2.6.6")
    writeFileSync(join(contents, "Info.plist"), plist("com.other.app"))
    expect(() => validateApp(job.stagedApp)).toThrow("not Cogpit")
  })

  it("refuses to install a bundle without an executable cogpit-core", () => {
    expect(() => validateUpdate(job.stagedApp)).toThrow("without an executable cogpit-core")
    mkdirSync(join(contents, "Resources/bin"))
    writeFileSync(join(contents, "Resources/bin/cogpit-core"), "fixture", { mode: 0o644 })
    expect(() => validateUpdate(job.stagedApp)).toThrow("without an executable cogpit-core")
    chmodSync(join(contents, "Resources/bin/cogpit-core"), 0o755)
    expect(validateUpdate(job.stagedApp)).toBe("2.6.6")
  })
})
