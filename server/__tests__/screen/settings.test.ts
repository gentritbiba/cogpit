// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const write = vi.hoisted(() => ({ fail: false, gate: null as Promise<void> | null, calls: 0, failCall: 0 }))
vi.mock("../../atomicJsonFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../atomicJsonFile")>()
  return {
    ...actual,
    writeOwnerOnlyJson: async (...args: Parameters<typeof actual.writeOwnerOnlyJson>) => {
      const call = ++write.calls
      if (write.gate) await write.gate
      if (write.fail || call === write.failCall) throw new Error("disk full")
      return actual.writeOwnerOnlyJson(...args)
    },
  }
})
const fsWrites = vi.hoisted(() => ({ fail: false, failWrite: false }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fsWrites.fail || fsWrites.failWrite) throw new Error("read-only")
      return actual.writeFile(...args)
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (fsWrites.fail) throw Object.assign(new Error("read-only"), { code: "EROFS" })
      return actual.unlink(...args)
    },
  }
})

import { getDataRoot, setDataRoot } from "../../config"
import { __resetScreenSettingsForTest, changeScreenMode, retryUnsavedRevocation, screenMode, sharingGeneration } from "../../screen/settings"

const previousDataRoot = getDataRoot()
let dir: string
const file = () => join(dir, "screen.json")
const stored = async () => JSON.parse(await readFile(file(), "utf-8")) as unknown

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogpit-screen-settings-"))
  setDataRoot(dir)
  __resetScreenSettingsForTest()
  write.fail = false
  write.gate = null
  write.calls = 0
  write.failCall = 0
  fsWrites.fail = false
  fsWrites.failWrite = false
})
afterEach(() => rm(dir, { recursive: true, force: true }))
afterAll(() => setDataRoot(previousDataRoot))

/** As after a restart: the mode is read from the file again. */
function reload(): string {
  __resetScreenSettingsForTest()
  return screenMode()
}

describe("screen sharing settings", () => {
  it("turns sharing on only once it is saved, and a failed save leaves it as it was", async () => {
    write.fail = true
    await expect(changeScreenMode("control")).rejects.toThrow("disk full")
    expect(screenMode()).toBe("off")
    write.fail = false
    const generation = sharingGeneration()
    await changeScreenMode("view")
    expect(screenMode()).toBe("view")
    expect(sharingGeneration()).toBe(generation + 1)
  })

  it("never lets a pending turn-on outlast a later Stop", async () => {
    let release!: () => void
    write.gate = new Promise<void>((resolve) => { release = resolve })
    const raising = changeScreenMode("control")
    const stopping = changeScreenMode("off")
    expect(screenMode()).toBe("off")
    release()
    await Promise.all([raising, stopping])
    expect(screenMode()).toBe("off")
    expect(await stored()).toEqual({ mode: "off" })
  })

  it("saves off in place when the atomic write fails, so a restart keeps it off", async () => {
    await changeScreenMode("control")
    write.fail = true
    await changeScreenMode("off")
    expect(await stored()).toEqual({ mode: "off" })
    expect(reload()).toBe("off")
  })

  it("removes the file when it cannot be written at all", async () => {
    await changeScreenMode("view")
    write.fail = true
    fsWrites.failWrite = true
    await changeScreenMode("off")
    await expect(readFile(file(), "utf-8")).rejects.toThrow()
    expect(reload()).toBe("off")
  })

  it("keeps off in memory when nothing can be saved, and saves it on the next try", async () => {
    await writeFile(file(), JSON.stringify({ mode: "control" }))
    expect(reload()).toBe("control")
    write.fail = true
    fsWrites.fail = true
    await expect(changeScreenMode("off")).rejects.toThrow("disk full")
    expect(screenMode()).toBe("off")
    write.fail = false
    fsWrites.fail = false
    await retryUnsavedRevocation()
    expect(retryUnsavedRevocation()).toBeNull()
    expect(reload()).toBe("off")
  })

  it("saves only the latest of several queued raises, so a failed one cannot leave an earlier one on disk", async () => {
    let release!: () => void
    write.gate = new Promise<void>((resolve) => { release = resolve })
    const first = changeScreenMode("control")
    const second = changeScreenMode("view")
    write.fail = true
    release()
    await first
    await expect(second).rejects.toThrow("disk full")
    expect(screenMode()).toBe("off")
    expect(reload()).toBe("off")
  })

  it("does not let a retry of an unsaved Stop cancel a turn-on asked for since", async () => {
    await writeFile(file(), JSON.stringify({ mode: "view" }))
    expect(reload()).toBe("view")
    write.fail = true
    fsWrites.fail = true
    await expect(changeScreenMode("off")).rejects.toThrow()
    write.fail = false
    fsWrites.fail = false
    let release!: () => void
    write.gate = new Promise<void>((resolve) => { release = resolve })
    const enabling = changeScreenMode("control")
    expect(retryUnsavedRevocation()).toBeNull()
    release()
    await enabling
    expect(screenMode()).toBe("control")
    expect(reload()).toBe("control")
  })

  // Residual risk, for the lead to accept or close with an always-off start:
  // when every way of saving fails and the process restarts before a retry,
  // the earlier mode comes back.
  it("cannot keep a Stop across a restart when nothing at all can be saved", async () => {
    await writeFile(file(), JSON.stringify({ mode: "control" }))
    expect(reload()).toBe("control")
    write.fail = true
    fsWrites.fail = true
    await expect(changeScreenMode("off")).rejects.toThrow()
    expect(screenMode()).toBe("off")
    expect(reload()).toBe("control")
  })

  it("puts back the mode in effect when a raise superseded mid-write is followed by a failed one", async () => {
    let release!: () => void
    write.gate = new Promise<void>((resolve) => { release = resolve })
    const first = changeScreenMode("control")
    // The first write has entered and waits; the second request supersedes it.
    await vi.waitFor(() => expect(write.calls).toBe(1))
    const second = changeScreenMode("view")
    write.failCall = 2
    release()
    await first
    await expect(second).rejects.toThrow("disk full")
    expect(screenMode()).toBe("off")
    expect(reload()).toBe("off")
  })

  it("saves a step down in place when the atomic write fails, so a restart keeps it down", async () => {
    await changeScreenMode("control")
    write.fail = true
    await changeScreenMode("view")
    expect(screenMode()).toBe("view")
    expect(await stored()).toEqual({ mode: "view" })
    expect(reload()).toBe("view")
  })
})
