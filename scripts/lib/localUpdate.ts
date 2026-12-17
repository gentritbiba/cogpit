import { execFileSync } from "node:child_process"
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { bundledCoreBinary } from "../../electron/bundledCore.ts"
import { verifyLocalSigning } from "./localSigning.ts"

export interface LocalUpdateJob {
  format: 1
  appPath: string
  stagedApp: string
  /** The signer the build was verified against: a certificate fingerprint or "-" for ad hoc. */
  identity: string
  pid: number
  status: "building" | "starting" | "waiting" | "installing"
  relaunch: boolean
}

export function updateDirectory(appPath: string): string {
  return join(dirname(appPath), `.${basename(appPath)}.local-update`)
}

export function writeJob(job: LocalUpdateJob): void {
  const path = join(updateDirectory(job.appPath), "job.json")
  writeFileSync(`${path}.tmp`, JSON.stringify(job, null, 2), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

type RecordedJob = Omit<LocalUpdateJob, "identity"> & { identity?: string }

/** Any job this script has written, including ones from before it recorded the signer: enough to recover or clean up. */
function readRecordedJob(appPath: string): RecordedJob {
  const directory = updateDirectory(appPath)
  const job: RecordedJob = JSON.parse(readFileSync(join(directory, "job.json"), "utf8"))
  if (job.format !== 1 || job.appPath !== appPath || !(job.identity === undefined || typeof job.identity === "string")
    || !Number.isSafeInteger(job.pid) || job.pid <= 0
    || typeof job.stagedApp !== "string" || !resolve(job.stagedApp).startsWith(`${join(directory, "build")}${sep}`)) {
    throw new Error(`Unrecognized update state at ${directory}; it has been left untouched.`)
  }
  return job
}

export function readJob(appPath: string): LocalUpdateJob {
  const job = readRecordedJob(appPath)
  if (job.identity === undefined) throw new Error(`The update at ${updateDirectory(appPath)} has no verified signer and will not be installed.`)
  return { ...job, identity: job.identity }
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

export function appProcessIds(appPath: string, listing: string): number[] {
  const prefix = `${appPath}/Contents/`
  return listing.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    return match && match[2].startsWith(prefix) ? [Number(match[1])] : []
  })
}

export function runningAppProcesses(appPath: string): number[] {
  return appProcessIds(appPath, execFileSync("/bin/ps", ["-ww", "-axo", "pid=,comm="], { encoding: "utf8" }))
}

/** A Cogpit bundle, as any release installed it: identity, executable and app archive. Returns its version. */
export function validateApp(appPath: string): string {
  if (!lstatSync(appPath).isDirectory() || !appPath.endsWith(".app")) {
    throw new Error(`Expected a regular application bundle: ${appPath}`)
  }
  const plist = join(appPath, "Contents/Info.plist")
  const readValue = (key: string) => execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plist], { encoding: "utf8" }).trim()
  if (readValue("CFBundleIdentifier") !== "com.cogpit.app" || readValue("CFBundleExecutable") !== "Cogpit") {
    throw new Error(`Refusing to replace a bundle that is not Cogpit: ${appPath}`)
  }
  accessSync(join(appPath, "Contents/MacOS/Cogpit"), constants.X_OK)
  accessSync(join(appPath, "Contents/Resources/app.asar"), constants.R_OK)
  return readValue("CFBundleShortVersionString")
}

/**
 * A bundle about to be installed: {@link validateApp} plus the cogpit-core its
 * server cannot start without. The bundle it replaces may predate the core.
 */
export function validateUpdate(appPath: string): string {
  const version = validateApp(appPath)
  try {
    accessSync(bundledCoreBinary(join(appPath, "Contents/Resources")), constants.X_OK)
  } catch {
    throw new Error(`Refusing to install a Cogpit bundle without an executable cogpit-core: ${appPath}`)
  }
  return version
}

export function acquireUpdate(appPath: string, isAlive = processExists): string {
  const directory = updateDirectory(appPath)
  try {
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!lstatSync(directory).isDirectory()) throw new Error(`Update path is not a directory: ${directory}`)
    const previousJob = readRecordedJob(appPath)
    if (isAlive(previousJob.pid)) {
      throw new Error(`A local update is already ${previousJob.status} (PID ${previousJob.pid}). Quit Cogpit when you are ready to apply it.`)
    }
    const backup = join(directory, "previous.app")
    if (existsSync(backup)) {
      if (existsSync(appPath)) {
        throw new Error(`An interrupted install left a backup at ${backup}. Both copies have been preserved; inspect them before retrying.`)
      }
      renameSync(backup, appPath)
    }
    rmSync(directory, { recursive: true })
    mkdirSync(directory, { mode: 0o700 })
  }
  return directory
}

export function installApp(job: LocalUpdateJob, options: {
  rename?: typeof renameSync
  launch?: (appPath: string) => void
} = {}): void {
  const rename = options.rename ?? renameSync
  const backup = join(updateDirectory(job.appPath), "previous.app")
  const hadPrevious = existsSync(job.appPath)
  if (hadPrevious) rename(job.appPath, backup)
  let installed = false
  try {
    rename(job.stagedApp, job.appPath)
    installed = true
    if (job.relaunch) (options.launch ?? launchApp)(job.appPath)
  } catch (error) {
    if (installed) rename(job.appPath, job.stagedApp)
    if (hadPrevious) rename(backup, job.appPath)
    throw error
  }
  if (hadPrevious) rmSync(backup, { recursive: true })
}

function launchApp(appPath: string): void {
  execFileSync("/usr/bin/open", [appPath], { stdio: "pipe" })
}

export async function applyWhenClosed(job: LocalUpdateJob, options: {
  processes?: (appPath: string) => number[]
  wait?: () => Promise<unknown>
  install?: (job: LocalUpdateJob) => void
  validateStaged?: (appPath: string) => string
  validateInstalled?: (appPath: string) => string
  verifySigning?: (appPath: string, stagedApp: string, identity: string) => void
} = {}): Promise<void> {
  const processes = options.processes ?? runningAppProcesses
  const wait = options.wait ?? (() => delay(1000))
  job.status = "waiting"
  writeJob(job)
  while (processes(job.appPath).length > 0) await wait()
  const validateStaged = options.validateStaged ?? validateUpdate
  const validateInstalled = options.validateInstalled ?? validateApp
  const verifySigning = options.verifySigning ?? verifyLocalSigning
  validateStaged(job.stagedApp)
  if (existsSync(job.appPath)) validateInstalled(job.appPath)
  verifySigning(job.appPath, job.stagedApp, job.identity)
  // Check again after validation, including helpers that can outlive the window.
  if (processes(job.appPath).length > 0) return applyWhenClosed(job, options)
  job.status = "installing"
  writeJob(job)
  const install = options.install ?? installApp
  install(job)
}

export function resolveAppPath(value = "/Applications/Cogpit.app"): string {
  const appPath = resolve(value)
  if (basename(appPath) !== "Cogpit.app") throw new Error("The destination must be named Cogpit.app.")
  return join(realpathSync(dirname(appPath)), basename(appPath))
}
