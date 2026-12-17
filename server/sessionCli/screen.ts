import { randomBytes } from "node:crypto"
import { chmod, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import {
  SCREEN_ACTOR_HEADER,
  type ScreenButton,
  type ScreenDisplay,
  type ScreenInputEvent,
  type ScreenStatus,
} from "../../shared/screen/types"
import { callDevice, DeviceRequestError, deviceJson, DeviceResponseTooLargeError } from "../hub/deviceRequest"
import { getDeviceName } from "../routes/hello"
import {
  readScreenClipboard,
  requireScreenMode,
  ScreenRefusal,
  screenShotFrom,
  screenShotQuery,
  screenStatus,
  sendScreenInput,
  takeScreenshot,
  wakeScreenDisplay,
  writeScreenClipboard,
  type ScreenInputRequest,
  type ScreenShot,
  type ScreenShotOptions,
} from "../screen/service"
import { screenActorHeader, type ScreenActor } from "../screen/actorHeader"
import { LOCAL_CALLER } from "../screen/caller"
import { hostNamed } from "../sessionHosts"
import { sessionTitleById } from "../sessionPaths"
import { json, parseArgs, UsageError, type CliInvocation, type CliOutput, type ParsedArgs } from "./args"
import { chordCodes } from "./screenKeys"

/** The long edge `shot` scales to unless `--max` says otherwise. */
const DEFAULT_SHOT_MAX = 1568

export const SCREEN_USAGE = `  screen status [--device NAME]
        Whether this computer (or a device) shares its screen: the mode a person
        set (off, view, control), its displays, permissions and who is watching.
  screen shot [--display ID] [--max PX] [--png] [--device NAME]
        Save a screenshot on this computer and print its path, size and display.
        Open the image to see the screen. It fits --max on its long edge
        (default ${DEFAULT_SHOT_MAX}); X and Y in the commands below are pixels of that image.
  screen wake [--display ID] [--device NAME]
        Turn on a display that is switched off to save power, when a screenshot
        says it is asleep. It types and clicks nothing, so view only allows it.
  screen click X Y [--right|--middle] [--double]
  screen move X Y
  screen drag X1 Y1 X2 Y2
  screen scroll X Y [--dy N] [--dx N]
        Pointer input at pixels of the last screenshot (notches for scroll,
        + is down/right; default --dy 3). Each takes --display, --max (the
        screenshot's) and --device.
  screen type TEXT          Type text, whatever the keyboard layout.
  screen key KEYS...        Press keys or chords: enter, esc, ctrl+c, cmd+space,
                            ctrl+shift+t, f5, or KeyboardEvent.code names.
  screen clipboard [get | set TEXT]
        Read or replace the screen's clipboard.
        Screen control needs a person to turn sharing on at that computer; never
        act on a screen a person is using unless they asked you to.`

const MAX_SHOTS_KEPT = 50
const SHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function shotsDir(): string {
  return join(homedir(), ".cogpit", "screen", "shots")
}

interface ScreenTarget {
  /** The device's name, absent for this computer. */
  device?: string
  /** How errors name the target: "this computer" or `device "x"`. */
  where: string
  status(): Promise<ScreenStatus>
  shot(options: ScreenShotOptions): Promise<ScreenShot>
  wake(display: string | undefined): Promise<void>
  input(input: ScreenInputRequest): Promise<void>
  clipboardGet(): Promise<string | null>
  clipboardSet(text: string): Promise<void>
}

function localTarget(actor: ScreenActor): ScreenTarget {
  const caller = { ...actor, label: LOCAL_CALLER }
  return {
    where: LOCAL_CALLER,
    status: screenStatus,
    shot: (options) => takeScreenshot(screenShotQuery(options), caller),
    wake: (display) => wakeScreenDisplay(display, caller),
    input: (input) => sendScreenInput(input, caller),
    clipboardGet: () => readScreenClipboard(caller),
    clipboardSet: (text) => writeScreenClipboard(text, caller),
  }
}

const screenApiChecked = new Set<string>()

async function requireScreenApi(deviceId: string, name: string): Promise<void> {
  if (screenApiChecked.has(deviceId)) return
  const hello = await deviceJson<{ screenApi?: number }>(deviceId, "GET", "/api/hello")
  if (!hello.screenApi) throw new Error(`Device "${name}" runs a Cogpit without screen control; update Cogpit there`)
  screenApiChecked.add(deviceId)
}

function deviceTarget(id: string, name: string, actor: ScreenActor): ScreenTarget {
  const headers = { [SCREEN_ACTOR_HEADER]: screenActorHeader({ ...actor, device: getDeviceName() }) }
  const call = async (method: string, path: string, body?: unknown) => {
    await requireScreenApi(id, name)
    return callDevice(id, {
      method,
      path: `/api/screen${path}`,
      headers,
      ...(body === undefined ? {} : { body: Buffer.from(JSON.stringify(body)), contentType: "application/json" }),
    })
  }
  const parsed = <T>(response: { body: Buffer }) => JSON.parse(response.body.toString("utf-8")) as T
  return {
    device: name,
    where: `device "${name}"`,
    status: async () => parsed<ScreenStatus>(await call("GET", "/status")),
    shot: async (options) => {
      try {
        return screenShotFrom(await call("GET", `/screenshot${screenShotQuery(options)}`))
      } catch (error) {
        const cause = error instanceof Error && error.cause instanceof DeviceResponseTooLargeError ? error.cause : error
        if (!(cause instanceof DeviceResponseTooLargeError)) throw error
        const mib = Math.round(cause.limit / (1024 * 1024))
        throw new Error(`The screenshot from device "${name}" is larger than the hub passes on (${mib} MiB). Take it as JPEG, or with a smaller --max.`)
      }
    },
    wake: async (display) => {
      await call("POST", "/wake", display === undefined ? {} : { display })
    },
    input: async (input) => {
      await call("POST", "/input", input)
    },
    clipboardGet: async () => parsed<{ text?: string | null }>(await call("GET", "/clipboard")).text ?? null,
    clipboardSet: async (text) => {
      await call("PUT", "/clipboard", { text })
    },
  }
}

// ── Coordinates ─────────────────────────────────────────────────────────────

/** The size a display's screenshot has when it fits `max` on its long edge, never scaled up. */
export function fittedSize(width: number, height: number, max: number): { width: number; height: number } {
  const scale = Math.min(1, max / width, max / height)
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

function pixel(value: string | undefined, name: string): number {
  const number = Number(value)
  if (value === undefined || value.trim() === "" || !Number.isFinite(number)) throw new UsageError(`${name} must be a number of pixels`)
  return number
}

/** Pixels of a screenshot of `size` to coordinates normalized to the display. */
export function normalize(x: number, y: number, size: { width: number; height: number }): { x: number; y: number } {
  if (x < 0 || y < 0 || x > size.width || y > size.height) {
    throw new UsageError(`(${x}, ${y}) is outside the ${size.width}×${size.height} screenshot; take a new one with the same --max`)
  }
  return { x: x / size.width, y: y / size.height }
}

function chosenDisplay(status: ScreenStatus, id: string | undefined, where: string): ScreenDisplay {
  const display = id === undefined ? status.displays.find((candidate) => candidate.primary) ?? status.displays[0] : status.displays.find((candidate) => candidate.id === id)
  if (!display) {
    if (id === undefined) throw new Error(`${where} reports no display${status.reason ? `: ${status.reason}` : ""}`)
    throw new UsageError(`No display "${id}" on ${where}; displays: ${status.displays.map((candidate) => candidate.id).join(", ")}`)
  }
  return display
}

function maxArg(args: ParsedArgs): number {
  const value = args.values.get("max")
  if (value === undefined) return DEFAULT_SHOT_MAX
  const max = Number(value)
  if (!Number.isInteger(max) || max < 64 || max > 8192) throw new UsageError("--max takes a whole number of pixels from 64 to 8192")
  return max
}

// ── Commands ────────────────────────────────────────────────────────────────

const POINTER_FLAGS = ["device", "display", "max"]

async function pointerCommand(target: ScreenTarget, verb: string, args: ParsedArgs): Promise<CliOutput> {
  const counts: Record<string, number> = { click: 2, move: 2, scroll: 2, drag: 4 }
  if (args.positionals.length !== counts[verb]) {
    throw new UsageError(`screen ${verb} needs ${verb === "drag" ? "X1 Y1 X2 Y2" : "X Y"}, pixels of the screenshot`)
  }
  const numbers = args.positionals.map((value, index) => pixel(value, index % 2 === 0 ? "X" : "Y"))
  const status = await target.status()
  // The mode the target reported, checked before anything else can fail.
  requireScreenMode("control", status.mode)
  const display = chosenDisplay(status, args.values.get("display"), target.where)
  const size = fittedSize(display.width, display.height, maxArg(args))
  const at = normalize(numbers[0], numbers[1], size)
  let events: ScreenInputEvent[]
  if (verb === "click") {
    const button: ScreenButton = args.switches.has("right") ? "right" : args.switches.has("middle") ? "middle" : "left"
    events = [{ type: "click", ...at, button, count: args.switches.has("double") ? 2 : 1 }]
  } else if (verb === "move") {
    events = [{ type: "move", ...at }]
  } else if (verb === "drag") {
    events = [{ type: "drag", from: at, to: normalize(numbers[2], numbers[3], size) }]
  } else {
    const dx = args.values.has("dx") ? pixel(args.values.get("dx"), "--dx") : 0
    const dy = args.values.has("dy") ? pixel(args.values.get("dy"), "--dy") : args.values.has("dx") ? 0 : 3
    events = [{ type: "move", ...at }, { type: "scroll", dx, dy }]
  }
  await target.input({ display: display.id, events })
  return json({ ok: true, ...(target.device ? { device: target.device } : {}), display: display.id })
}

async function pruneShots(dir: string): Promise<void> {
  const files = await readdir(dir).catch(() => [] as string[])
  const shots = await Promise.all(files.filter((file) => file.startsWith("shot-")).map(async (file) => {
    const path = join(dir, file)
    return { path, mtime: (await stat(path).catch(() => null))?.mtimeMs ?? 0 }
  }))
  shots.sort((a, b) => b.mtime - a.mtime)
  const cutoff = Date.now() - SHOT_MAX_AGE_MS
  await Promise.all(shots
    .filter((shot, index) => index >= MAX_SHOTS_KEPT || shot.mtime < cutoff)
    .map((shot) => unlink(shot.path).catch(() => undefined)))
}

async function shotCommand(target: ScreenTarget, args: ParsedArgs): Promise<CliOutput> {
  if (args.positionals.length) throw new UsageError("screen shot takes no arguments")
  const max = maxArg(args)
  const png = args.switches.has("png")
  const display = args.values.get("display")
  const note = [max === DEFAULT_SHOT_MAX ? "" : `--max ${max}`, display === undefined ? "" : `--display ${display}`].filter(Boolean).join(" ")
  const shot = await target.shot({ display, maxWidth: max, maxHeight: max, format: png ? "png" : "jpeg" })
  const dir = shotsDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await pruneShots(dir)
  const path = join(dir, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.${png ? "png" : "jpg"}`)
  await writeFile(path, shot.image, { mode: 0o600 })
  await chmod(path, 0o600)
  return json({
    path,
    width: shot.width,
    height: shot.height,
    display: shot.display,
    ...(target.device ? { device: target.device } : {}),
    ...(note ? { note: `Pass ${note} to the input commands for this screenshot` } : {}),
  })
}

/** A plain word as it is, anything else single-quoted, so a command printed for an agent runs as shown. */
function shellArg(value: string): string {
  return /^[\w.:@/+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** Where the device or the core's own words say what went wrong, in terms of the target. */
function explain(error: unknown, target: ScreenTarget, display: string | undefined): Error {
  const { where } = target
  const code = error instanceof ScreenRefusal || error instanceof DeviceRequestError ? error.code : undefined
  switch (code) {
    case "SCREEN_DISABLED":
      return new Error(`Screen sharing is off on ${where}. Only a person at ${where === LOCAL_CALLER ? "this" : "that"} computer can turn it on (Settings → Sharing → Screen sharing); ask the user.`)
    case "SCREEN_VIEW_ONLY":
      return new Error(`${where[0].toUpperCase()}${where.slice(1)} shares its screen view only: screenshots work, input and the clipboard do not. A person there can allow control in Settings → Sharing → Screen sharing.`)
    case "SCREEN_DISPLAY_ASLEEP": {
      const wake = ["cogpit-session screen wake", display === undefined ? "" : `--display ${shellArg(display)}`, target.device ? `--device ${shellArg(target.device)}` : ""].filter(Boolean).join(" ")
      return new Error(`${(error as Error).message.replace(/\.$/, "")}. Run \`${wake}\` to turn it on, then try again.`)
    }
    case "SCREEN_STOPPED":
      return new Error(`The person at ${where} stopped screen sharing from the system, so it is now off. Only they can turn it on again; ask the user.`)
    case "FORBIDDEN":
      return new Error(`Only an admin of ${where} can use its screen`)
    default:
      return error instanceof Error ? error : new Error(String(error))
  }
}

export async function screenCommand(inv: CliInvocation, rest: string[]): Promise<CliOutput> {
  const [verb, ...more] = rest
  const args = parseArgs(more, [...POINTER_FLAGS, "dx", "dy"], ["right", "middle", "double", "png"])
  if (!inv.admin) throw new Error("Only an admin can use a computer's screen")
  const name = inv.callerSessionId ? await sessionTitleById(inv.callerSessionId).catch(() => null) : null
  const actor = { ...(inv.callerSessionId ? { sessionId: inv.callerSessionId } : {}), ...(name ? { name } : {}) }
  const deviceName = args.values.get("device")
  const host = deviceName === undefined ? null : hostNamed(deviceName)
  const target = host?.remote ? deviceTarget(host.id, host.name, actor) : localTarget(actor)
  try {
    switch (verb) {
      case "status":
        return json({ ...(target.device ? { device: target.device } : {}), ...(await target.status()) })
      case "shot":
        return await shotCommand(target, args)
      case "wake": {
        if (args.positionals.length) throw new UsageError("screen wake takes no arguments; name a display with --display")
        const display = args.values.get("display")
        await target.wake(display)
        return json({ ok: true, ...(target.device ? { device: target.device } : {}), ...(display === undefined ? {} : { display }) })
      }
      case "click":
      case "move":
      case "drag":
      case "scroll":
        return await pointerCommand(target, verb, args)
      case "type": {
        const text = args.positionals.join(" ")
        if (!text) throw new UsageError("screen type needs the text to type")
        await target.input({ events: [{ type: "text", text }] })
        return json({ ok: true, ...(target.device ? { device: target.device } : {}) })
      }
      case "key": {
        if (!args.positionals.length) throw new UsageError("screen key needs keys, such as enter or ctrl+c")
        const events: ScreenInputEvent[] = args.positionals.map((chord) => ({ type: "press", keys: chordCodes(chord) }))
        await target.input({ events })
        return json({ ok: true, ...(target.device ? { device: target.device } : {}), pressed: events.map((event) => (event.type === "press" ? event.keys.join("+") : "")) })
      }
      case "clipboard": {
        const [action = "get", ...text] = args.positionals
        if (action === "get") return json({ text: (await target.clipboardGet()) ?? "" })
        if (action !== "set") throw new UsageError("screen clipboard needs get or set TEXT")
        await target.clipboardSet(text.join(" "))
        return json({ ok: true })
      }
      default:
        throw new UsageError("screen needs status, shot, wake, click, move, drag, scroll, type, key or clipboard")
    }
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw explain(error, target, args.values.get("display"))
  }
}
