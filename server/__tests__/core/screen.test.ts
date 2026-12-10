// @vitest-environment node
/**
 * The one suite that boots the real core on the fake screen backend. Tests
 * that need a fake screen behind a real core belong in this file, so the
 * sharded suite boots no extra cores.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CORE_SECRET_HEADER } from "../../core/protocol"
import { startCore, type CoreEndpoint, type CoreLease, whenCoreReady } from "../../core/supervisor"
import type { ScreenCoreStatus } from "../../../shared/screen/types"

let lease: CoreLease
let core: CoreEndpoint
let dataDir: string

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cogpit-screen-core-"))
  lease = await startCore({ dataDir, screenBackend: "fake" })
  core = await whenCoreReady()
})

afterAll(async () => {
  await lease.release()
  await rm(dataDir, { recursive: true, force: true })
})

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${core.origin}/v1/screen${path}`, {
    ...init,
    headers: { [CORE_SECRET_HEADER]: core.secret, "content-type": "application/json", ...init.headers },
  })
}

describe("the core on the fake screen backend", () => {
  it("reports the fake's displays in the shared status shape", async () => {
    const response = await call("/status")
    expect(response.status).toBe(200)
    const status = await response.json() as ScreenCoreStatus
    expect(status).toMatchObject({
      backend: "fake",
      available: true,
      permissions: { capture: "granted", input: "granted" },
      clipboard: true,
    })
    expect(status.displays.map((display) => [display.id, display.width, display.height, display.primary]))
      .toEqual([["fake-1", 1280, 800, true], ["fake-2", 1920, 1080, false]])
  })

  it("expands input and records it", async () => {
    const input = await call("/input", {
      method: "POST",
      body: JSON.stringify({ display: "fake-2", events: [{ type: "click", x: 0.25, y: 0.5 }] }),
    })
    expect(input.status).toBe(204)
    const events = await (await call("/fake/events")).json() as Array<{ display: string; event: { type: string } }>
    expect(events.map(({ display, event }) => `${display} ${event.type}`))
      .toEqual(["fake-2 move", "fake-2 button", "fake-2 button"])

    const refused = await call("/input", { method: "POST", body: JSON.stringify({ events: [{ type: "key", code: "Hyper", action: "down" }] }) })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: "INVALID_REQUEST" })
  })

  it("answers a screenshot fitted to the requested size", async () => {
    const response = await call("/screenshot?maxWidth=640")
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/jpeg")
    expect(response.headers.get("x-screen-display")).toBe("fake-1")
    expect([response.headers.get("x-screen-width"), response.headers.get("x-screen-height")]).toEqual(["640", "400"])
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8])
  })
})
