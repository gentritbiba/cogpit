// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { SCREEN_ACTOR_HEADER } from "../../../shared/screen/types"
import type { CoreEndpoint } from "../../core/supervisor"
import { ASLEEP_MESSAGE, FakeScreenCore, FAKE_STATUS } from "../screen/fakeCore"

const hoisted = vi.hoisted(() => ({
  endpoint: null as CoreEndpoint | null,
  callDevice: vi.fn(),
  deviceJson: vi.fn(),
  title: vi.fn(async (_id: string): Promise<string | null> => null),
}))
vi.mock("../../sessionPaths", () => ({ sessionTitleById: hoisted.title }))
vi.mock("../../core/supervisor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../core/supervisor")>()),
  whenCoreReady: async () => hoisted.endpoint!,
}))
vi.mock("../../hub/deviceRequest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hub/deviceRequest")>()),
  callDevice: hoisted.callDevice,
  deviceJson: hoisted.deviceJson,
}))
vi.mock("../../sessionHosts", () => ({
  hostNamed: (name: string) => (name === "local" ? { remote: false, id: "local", name: "local" } : { remote: true, id: `dev-${name}`, name }),
}))

import { PERSONAL_EDITION } from "../../edition"
import { DeviceRequestError, DeviceResponseTooLargeError } from "../../hub/deviceRequest"
import { getDeviceName } from "../../routes/hello"
import { getDataRoot, setDataRoot } from "../../config"
import { cleanActorLabel, screenActorFrom } from "../../screen/actorHeader"
import { __resetScreenServiceForTest } from "../../screen/service"
import { __resetScreenSettingsForTest } from "../../screen/settings"
import { __resetScreenStateForTest, screenHostState, setScreenMode } from "../../screen/state"
import type { CliInvocation } from "../../sessionCli/commands"
import { runSessionCli } from "../../sessionCli/commands"
import { fittedSize, normalize, screenCommand, shotsDir } from "../../sessionCli/screen"
import { UsageError } from "../../sessionCli/args"
import { chordCodes, keyCode } from "../../sessionCli/screenKeys"

const core = new FakeScreenCore()
const previousDataRoot = getDataRoot()
/** os.homedir() reads HOME, and USERPROFILE on Windows. */
const HOME_VARIABLES = ["HOME", "USERPROFILE"] as const
const previousHome = HOME_VARIABLES.map((name) => process.env[name])
let dir: string

beforeAll(async () => {
  await core.start()
  hoisted.endpoint = core.endpoint
})
afterAll(async () => {
  try {
    await core.stop()
  } finally {
    setDataRoot(previousDataRoot)
    HOME_VARIABLES.forEach((name, index) => {
      if (previousHome[index] === undefined) delete process.env[name]
      else process.env[name] = previousHome[index]
    })
  }
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-screen-cli-"))
  setDataRoot(dir)
  for (const name of HOME_VARIABLES) process.env[name] = dir
  __resetScreenSettingsForTest()
  __resetScreenServiceForTest()
  __resetScreenStateForTest()
  core.reset()
  hoisted.callDevice.mockReset()
  hoisted.deviceJson.mockReset()
  hoisted.title.mockReset()
  hoisted.title.mockResolvedValue(null)
  await setScreenMode("control")
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const run = (argv: string[], overrides: Partial<CliInvocation> = {}) => screenCommand({
  argv: ["screen", ...argv],
  cwd: dir,
  invocationId: "i1",
  scope: "local",
  admin: true,
  visible: PERSONAL_EDITION.access.visibilityFor({} as never),
  callerSessionId: "s-agent",
  ...overrides,
}, argv)

const output = async (argv: string[], overrides: Partial<CliInvocation> = {}) => JSON.parse((await run(argv, overrides)).stdout) as Record<string, unknown>
const lastInput = () => core.requests.filter((request) => request.path === "/v1/screen/input").at(-1)?.body

describe("keys", () => {
  it("maps friendly names, letters, digits and function keys to codes", () => {
    expect(chordCodes("ctrl+shift+t")).toEqual(["ControlLeft", "ShiftLeft", "KeyT"])
    expect(chordCodes("cmd+space")).toEqual(["MetaLeft", "Space"])
    expect(["Enter", "esc", "win", "option", "5", "F12", "pgdn", "KeyQ", "AudioVolumeUp"].map(keyCode))
      .toEqual(["Enter", "Escape", "MetaLeft", "AltLeft", "Digit5", "F12", "PageDown", "KeyQ", "AudioVolumeUp"])
  })

  it("refuses what it cannot read", () => {
    expect(() => keyCode("f25")).toThrow("Unknown key")
    expect(() => keyCode("éé")).toThrow("Unknown key")
    expect(() => chordCodes("ctrl++")).toThrow("join keys with +")
  })
})

describe("coordinates", () => {
  it("fits the long edge and never scales up", () => {
    expect(fittedSize(3136, 1764, 1568)).toEqual({ width: 1568, height: 882 })
    expect(fittedSize(1764, 3136, 1568)).toEqual({ width: 882, height: 1568 })
    expect(fittedSize(1280, 800, 1568)).toEqual({ width: 1280, height: 800 })
  })

  it("normalizes pixels of the screenshot and refuses points outside it", () => {
    expect(normalize(784, 441, { width: 1568, height: 882 })).toEqual({ x: 0.5, y: 0.5 })
    expect(() => normalize(1569, 0, { width: 1568, height: 882 })).toThrow("outside the 1568×882 screenshot")
  })
})

describe("cogpit-session screen on this computer", () => {
  it("is for admins only", async () => {
    await expect(run(["status"], { admin: false })).rejects.toThrow("Only an admin")
  })

  it("prints the status with the host state", async () => {
    expect(await output(["status"])).toMatchObject({ backend: "fake", mode: "control", displays: FAKE_STATUS.displays })
  })

  it("saves a screenshot owner-only and counts the agent as watching", async () => {
    const shot = await output(["shot"])
    expect(shot).toMatchObject({ width: 1280, height: 800, display: "d1" })
    expect(String(shot.path).startsWith(shotsDir())).toBe(true)
    expect(String(shot.path).startsWith(join(dir, ".cogpit", "screen", "shots"))).toBe(true)
    expect(await readFile(String(shot.path), "utf-8")).toBe("fake-image")
    if (process.platform !== "win32") expect((await stat(String(shot.path))).mode & 0o777).toBe(0o600)
    expect(Object.fromEntries(core.requests.at(-1)!.query)).toEqual({ maxWidth: "1568", maxHeight: "1568", format: "jpeg" })
    expect(screenHostState().presence).toEqual([expect.objectContaining({ kind: "agent", sessionId: "s-agent", control: false })])
  })

  it("labels the agent with its session's title, or its short id without one", async () => {
    await output(["shot"])
    expect(screenHostState().presence[0]).toMatchObject({ label: "Agent s-agent" })
    hoisted.title.mockResolvedValue("Fix the login bug")
    await output(["shot"])
    expect(hoisted.title).toHaveBeenLastCalledWith("s-agent")
    expect(screenHostState().presence[0]).toMatchObject({ label: "Fix the login bug" })
  })

  it("keeps a png, another display and a smaller size when asked, and says to reuse --max", async () => {
    const shot = await output(["shot", "--display", "d2", "--max", "1000", "--png"])
    expect(shot).toMatchObject({ width: 1000, height: 563, display: "d2", note: "Pass --max 1000 --display d2 to the input commands for this screenshot" })
    expect(String(shot.path).endsWith(".png")).toBe(true)
  })

  it("prunes old screenshots", async () => {
    const shots = shotsDir()
    await mkdir(shots, { recursive: true })
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    for (let index = 0; index < 60; index++) {
      const path = join(shots, `shot-old-${index}.jpg`)
      await writeFile(path, "x")
      if (index < 5) await utimes(path, old, old)
    }
    await output(["shot"])
    const left = await readdir(shots)
    expect(left.length).toBeLessThanOrEqual(51)
    expect(left).not.toContain("shot-old-0.jpg")
  })

  it("clicks at pixels of the screenshot, normalized to the display", async () => {
    await output(["click", "640", "400"])
    expect(lastInput()).toEqual({ display: "d1", events: [{ type: "click", x: 0.5, y: 0.5, button: "left", count: 1 }] })
    await output(["click", "784", "441", "--display", "d2", "--right", "--double"])
    expect(lastInput()).toEqual({ display: "d2", events: [{ type: "click", x: 0.5, y: 0.5, button: "right", count: 2 }] })
    await output(["click", "500", "281", "--display", "d2", "--max", "1000"])
    expect(lastInput()).toMatchObject({ events: [{ x: 0.5, y: 281 / 563 }] })
    expect(screenHostState().agentActivity).toMatchObject({ sessionId: "s-agent", display: "d2" })
  })

  it("moves, drags and scrolls", async () => {
    await output(["move", "0", "800"])
    expect(lastInput()).toEqual({ display: "d1", events: [{ type: "move", x: 0, y: 1 }] })
    await output(["drag", "0", "0", "1280", "400"])
    expect(lastInput()).toEqual({ display: "d1", events: [{ type: "drag", from: { x: 0, y: 0 }, to: { x: 1, y: 0.5 } }] })
    await output(["scroll", "640", "400"])
    expect(lastInput()).toEqual({ display: "d1", events: [{ type: "move", x: 0.5, y: 0.5 }, { type: "scroll", dx: 0, dy: 3 }] })
    await output(["scroll", "640", "400", "--dx", "-2"])
    expect(lastInput()).toMatchObject({ events: [{ type: "move" }, { type: "scroll", dx: -2, dy: 0 }] })
  })

  it("types text and presses keys", async () => {
    await output(["type", "héllo", "✓"])
    expect(lastInput()).toEqual({ events: [{ type: "text", text: "héllo ✓" }] })
    expect(await output(["key", "ctrl+shift+t", "Enter"])).toMatchObject({ pressed: ["ControlLeft+ShiftLeft+KeyT", "Enter"] })
    expect(lastInput()).toEqual({ events: [{ type: "press", keys: ["ControlLeft", "ShiftLeft", "KeyT"] }, { type: "press", keys: ["Enter"] }] })
  })

  it("reads and writes the clipboard", async () => {
    expect(await output(["clipboard"])).toEqual({ text: "remote text" })
    await output(["clipboard", "set", "new", "text"])
    expect(core.clipboard).toBe("new text")
  })

  it("counts reading the clipboard as watching and replacing it as controlling", async () => {
    await output(["clipboard"])
    expect(screenHostState().presence).toEqual([expect.objectContaining({ sessionId: "s-agent", control: false })])
    await output(["clipboard", "set", "x"])
    expect(screenHostState()).toMatchObject({
      presence: [expect.objectContaining({ sessionId: "s-agent", control: true })],
      agentActivity: { sessionId: "s-agent", summary: "Replaced the clipboard" },
    })
  })

  it("counts a call from outside any session as this computer", async () => {
    await output(["shot"], { callerSessionId: undefined })
    expect(screenHostState().presence).toEqual([{ kind: "agent", label: "this computer", since: expect.any(String), control: false }])
  })

  it("finds the display where the core lists it only when asked for the live layout", async () => {
    core.displaysOnlyLive = true
    expect(await output(["click", "640", "400"])).toEqual({ ok: true, display: "d1" })
    expect(await output(["status"])).toMatchObject({ displays: FAKE_STATUS.displays })
  })

  it("refuses bad arguments", async () => {
    await expect(run(["click", "1"])).rejects.toThrow("needs X Y")
    await expect(run(["click", "a", "1"])).rejects.toThrow("X must be a number")
    await expect(run(["click", "2000", "1"])).rejects.toThrow("outside the 1280×800 screenshot")
    await expect(run(["click", "1", "1", "--display", "d9"])).rejects.toThrow('No display "d9"')
    await expect(run(["shot", "--max", "10"])).rejects.toThrow("--max takes")
    await expect(run(["key"])).rejects.toThrow("needs keys")
    await expect(run(["fly"])).rejects.toThrow("screen needs")
  })

  it("explains view-only and off in words an agent can act on, before anything else can fail", async () => {
    await setScreenMode("view")
    await expect(run(["click", "1", "1"])).rejects.toThrow("This computer shares its screen view only")
    await expect(run(["click", "99999", "1", "--display", "nope"])).rejects.toThrow("This computer shares its screen view only")
    await setScreenMode("off")
    await expect(run(["shot"])).rejects.toThrow("Screen sharing is off on this computer. Only a person at this computer can turn it on")
    await setScreenMode("view")
    core.stopped = true
    await expect(run(["shot"])).rejects.toThrow("The person at this computer stopped screen sharing from the system, so it is now off")
    expect(screenHostState().mode).toBe("off")
  })

  it("wakes a sleeping display in view only, after a screenshot says to", async () => {
    await setScreenMode("view")
    core.asleep = true
    await expect(run(["shot"])).rejects.toThrow(`${ASLEEP_MESSAGE}. Run \`cogpit-session screen wake\` to turn it on, then try again.`)
    await expect(run(["shot", "--display", "d2"])).rejects.toThrow("Run `cogpit-session screen wake --display d2` to turn it on")
    expect(await output(["wake", "--display", "d2"])).toEqual({ ok: true, display: "d2" })
    expect(await output(["wake"])).toEqual({ ok: true })
    expect(core.requests.filter((request) => request.path === "/v1/screen/wake").map((request) => request.body)).toEqual([{ display: "d2" }, {}])
    expect(await output(["shot"])).toMatchObject({ display: "d1" })
    expect(screenHostState().agentActivity).toMatchObject({ sessionId: "s-agent", summary: "Woke the display" })
    await expect(run(["wake", "d2"])).rejects.toThrow("screen wake takes no arguments")
    await setScreenMode("off")
    await expect(run(["wake"])).rejects.toThrow("Screen sharing is off on this computer")
  })

  it("is listed and dispatched by the CLI", async () => {
    const help = await runSessionCli({ argv: ["help"], cwd: dir, invocationId: "i", scope: "local", admin: true, visible: PERSONAL_EDITION.access.visibilityFor({} as never) })
    expect(help.stdout).toContain("screen shot")
    expect(help.stdout).toContain("screen wake [--display ID] [--device NAME]")
    const status = await runSessionCli({ argv: ["screen", "status"], cwd: dir, invocationId: "i", scope: "local", admin: false, visible: PERSONAL_EDITION.access.visibilityFor({} as never) })
    expect(status).toMatchObject({ exitCode: 1, stderr: "Only an admin can use a computer's screen\n" })
  })
})

describe("cogpit-session screen --device", () => {
  const deviceStatus = { ...FAKE_STATUS, mode: "control", presence: [], agentActivity: null }
  const actorHeader = { [SCREEN_ACTOR_HEADER]: JSON.stringify({ sessionId: "s-agent", device: getDeviceName() }) }

  function deviceAnswers(screenApi = 1) {
    hoisted.deviceJson.mockResolvedValue({ screenApi: screenApi || undefined })
    hoisted.callDevice.mockImplementation(async (_id: string, call: { method: string; path: string }) => {
      if (call.path === "/api/screen/status") return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(deviceStatus)) }
      if (call.path.startsWith("/api/screen/screenshot")) {
        return { status: 200, headers: { "content-type": "image/jpeg", "x-screen-display": "d1", "x-screen-width": "1280", "x-screen-height": "800" }, body: Buffer.from("device-image") }
      }
      return { status: 204, headers: {}, body: Buffer.alloc(0) }
    })
  }

  it("refuses a device whose Cogpit has no screen control", async () => {
    deviceAnswers(0)
    await expect(run(["status", "--device", "old"])).rejects.toThrow('Device "old" runs a Cogpit without screen control; update Cogpit there')
    // Not a usage mistake, so no "see help" after it.
    await expect(run(["status", "--device", "old"])).rejects.not.toBeInstanceOf(UsageError)
    expect(hoisted.callDevice).not.toHaveBeenCalled()
  })

  it("calls the device's own routes, naming the calling session and this hub", async () => {
    deviceAnswers()
    expect(await output(["status", "--device", "laptop"])).toMatchObject({ device: "laptop", mode: "control" })
    expect(hoisted.callDevice).toHaveBeenCalledWith("dev-laptop", { method: "GET", path: "/api/screen/status", headers: actorHeader })

    const shot = await output(["shot", "--device", "laptop"])
    expect(shot).toMatchObject({ device: "laptop", width: 1280, height: 800, display: "d1" })
    expect(await readFile(String(shot.path), "utf-8")).toBe("device-image")
    expect(hoisted.callDevice).toHaveBeenLastCalledWith("dev-laptop", expect.objectContaining({ path: "/api/screen/screenshot?maxWidth=1568&maxHeight=1568&format=jpeg" }))

    await output(["click", "640", "400", "--device", "laptop"])
    const call = hoisted.callDevice.mock.calls.at(-1)![1] as { method: string; path: string; body: Buffer; headers: unknown }
    expect(call).toMatchObject({ method: "POST", path: "/api/screen/input", headers: actorHeader, contentType: "application/json" })
    expect(JSON.parse(call.body.toString())).toEqual({ display: "d1", events: [{ type: "click", x: 0.5, y: 0.5, button: "left", count: 1 }] })
    await output(["wake", "--display", "d2", "--device", "laptop"])
    const wake = hoisted.callDevice.mock.calls.at(-1)![1] as { method: string; path: string; body: Buffer; headers: unknown }
    expect(wake).toMatchObject({ method: "POST", path: "/api/screen/wake", headers: actorHeader, contentType: "application/json" })
    expect(JSON.parse(wake.body.toString())).toEqual({ display: "d2" })
    // Presence is the device's to record.
    expect(screenHostState().presence).toEqual([])
  })

  it("sends the session's title to a device in a header it reads back", async () => {
    deviceAnswers()
    const title = `Fix 🚀 the naïve — ${"x".repeat(100)}`
    hoisted.title.mockResolvedValue(title)
    await run(["shot", "--device", "laptop"])
    const header = (hoisted.callDevice.mock.calls.at(-1)![1] as { headers: Record<string, string> }).headers[SCREEN_ACTOR_HEADER]!
    expect(header).toMatch(/^[\x20-\x7e]+$/)
    expect(screenActorFrom({ headers: { [SCREEN_ACTOR_HEADER]: header } } as unknown as IncomingMessage))
      .toEqual({ sessionId: "s-agent", device: getDeviceName(), name: cleanActorLabel(title) })
  })

  it("says when a device's screenshot is larger than the hub passes on", async () => {
    deviceAnswers()
    const tooLarge = new Error('Could not reach device "laptop"', { cause: new DeviceResponseTooLargeError("laptop", 16 * 1024 * 1024) })
    hoisted.callDevice.mockRejectedValue(tooLarge)
    await expect(run(["shot", "--device", "laptop", "--png"])).rejects.toThrow('The screenshot from device "laptop" is larger than the hub passes on (16 MiB). Take it as JPEG, or with a smaller --max.')
  })

  it("names the device when it refuses", async () => {
    deviceAnswers()
    hoisted.callDevice.mockRejectedValue(new DeviceRequestError("dev-desk", 403, "Screen sharing is off on this computer.", "SCREEN_DISABLED"))
    await expect(run(["shot", "--device", "desk"])).rejects.toThrow('Screen sharing is off on device "desk". Only a person at that computer can turn it on')
    hoisted.callDevice.mockRejectedValue(new DeviceRequestError("dev-desk", 403, "Screen control needs this computer's administrator", "FORBIDDEN"))
    await expect(run(["shot", "--device", "desk"])).rejects.toThrow('Only an admin of device "desk" can use its screen')
    hoisted.callDevice.mockRejectedValue(new DeviceRequestError("dev-desk", 409, ASLEEP_MESSAGE, "SCREEN_DISPLAY_ASLEEP"))
    await expect(run(["shot", "--device", "desk"])).rejects.toThrow("Run `cogpit-session screen wake --device desk` to turn it on")
    await expect(run(["shot", "--device", `Ana's "desk" $(x)`, "--display", "HDMI A-1"]))
      .rejects.toThrow(`Run \`cogpit-session screen wake --display 'HDMI A-1' --device 'Ana'\\''s "desk" $(x)'\` to turn it on`)
  })
})

describe("cogpit-session skydive", () => {
  const ask = (args: string[], overrides: Partial<CliInvocation> = {}) => runSessionCli({
    argv: ["skydive", ...args], cwd: dir, invocationId: "sky", scope: "local", admin: true,
    visible: PERSONAL_EDITION.access.visibilityFor({} as never), callerSessionId: "agent", ...overrides,
  })
  const actions = () => core.requests.filter(req => req.path.endsWith("/skydive")).map(req => req.body)

  it("requires admin and control even to inspect the launcher", async () => {
    expect((await ask(["status"], { admin: false })).stderr).toContain("Only an admin")
    await setScreenMode("view")
    expect((await ask(["status"])).stderr).toContain("view only")
    await setScreenMode("off")
    expect((await ask(["task"])).stderr).toContain("off")
    expect(actions()).toEqual([])
  })

  it("sends a single Unicode message, reports busy and leaves stopping to the user", async () => {
    const result = await ask(["Open", "Calculator ✨"])
    expect(JSON.parse(result.stdout)).toEqual({ status: "working" })
    expect(actions()).toEqual([{ action: "status" }, { action: "send", text: "Open Calculator ✨" }])
    expect(lastInput()).toBeUndefined()
    expect((await ask(["wait", "--timeout", "0"])).exitCode).toBe(3)
    expect((await ask(["more"])).stderr).toContain("working")
    expect((await ask(["stop"])).stderr).toContain("press Stop in Skydive")
    expect(actions()).toHaveLength(4)
  })

  it("does not overwrite drafts or send unverified global keystrokes", async () => {
    core.skydive = "draft"
    expect((await ask(["task", "--shortcut", "ctrl+alt+space"])).stderr).toContain("draft")
    core.skydive = "hidden"
    expect((await ask(["task"])).stderr).toContain("Open Skydive")
    expect((await ask(["wait"])).exitCode).toBe(2)
    expect(lastInput()).toBeUndefined()
    expect(actions().every(item => (item as { action: string }).action === "status")).toBe(true)
  })

  it("opens only with a supplied shortcut, refusing a second concurrent submission", async () => {
    core.skydive = "closed"
    const task = ask(["send", "status", "--shortcut", "ctrl+option+space"])
    await vi.waitFor(() => expect(lastInput()).toEqual({ events: [{ type: "press", keys: ["ControlLeft", "AltLeft", "Space"] }] }))
    expect((await ask(["second"])).stderr).toContain("in progress")
    core.skydive = "ready"
    expect((await task).exitCode).toBe(0)
    expect(actions().at(-1)).toEqual({ action: "send", text: "status" })
  })

  it("stops when control was withdrawn and restored during launch", async () => {
    core.skydive = "closed"
    const task = ask(["task", "--shortcut", "ctrl+space"])
    await vi.waitFor(() => expect(lastInput()).toBeDefined())
    await setScreenMode("off")
    await setScreenMode("control")
    core.skydive = "ready"
    expect((await task).exitCode).toBe(1)
    expect(actions()).toEqual([{ action: "status" }])
  })

  it("rejects invalid arguments before touching the screen", async () => {
    const shortcuts = ["x", "enter+cmd", "cmd+a+b", "shift+space", "ctrl+alt"].map(chord => ["task", "--shortcut", chord])
    for (const args of [[], ["send", " "], ["wait", "--timeout", "-1"], ...shortcuts, ["task", "--device", "studio"], ["stop", "more"]]) {
      expect((await ask(args)).exitCode).toBe(1)
    }
    expect(actions()).toEqual([])
  })
})
