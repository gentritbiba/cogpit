// @vitest-environment node
import { describe, expect, it } from "vitest"

import { devScreenBackend } from "../../core/devScreen"

describe("dev screen switch", () => {
  it("is off unless it names the fake backend", () => {
    expect(devScreenBackend({})).toBeUndefined()
    expect(devScreenBackend({ COGPIT_DEV_SCREEN_BACKEND: " " })).toBeUndefined()
    expect(devScreenBackend({ COGPIT_DEV_SCREEN_BACKEND: "fake" })).toBe("fake")
  })

  it("refuses a real backend, which would drive the desktop the dev server runs on", () => {
    expect(() => devScreenBackend({ COGPIT_DEV_SCREEN_BACKEND: "x11" })).toThrow(/only be "fake"/)
  })
})
