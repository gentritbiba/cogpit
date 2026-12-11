// @vitest-environment node
import type { IncomingMessage } from "node:http"
import { describe, expect, it } from "vitest"

import { SCREEN_ACTOR_HEADER } from "../../../shared/screen/types"
import { cleanActorLabel, MAX_ACTOR_HEADER, screenActorFrom, screenActorHeader } from "../../screen/actorHeader"

const read = (value: string) => screenActorFrom({ headers: { [SCREEN_ACTOR_HEADER]: value } } as unknown as IncomingMessage)
const ascii = /^[\x20-\x7e]+$/

describe("cleanActorLabel", () => {
  it("keeps one line, without control or text-direction characters", () => {
    expect(cleanActorLabel("Fix  the\nlogin\tbug")).toBe("Fix the login bug")
    expect(cleanActorLabel("Fix\u0007 the‮ bug\u0000⁦")).toBe("Fix the bug")
    expect(cleanActorLabel("a؜b‎c‏d e")).toBe("abcd e")
  })

  it("caps a label at 80 characters, counting an emoji as one", () => {
    expect(cleanActorLabel("🚀".repeat(80))).toBe("🚀".repeat(80))
    expect(cleanActorLabel("🚀".repeat(81))).toBe(`${"🚀".repeat(79)}…`)
  })

  it("treats a missing, non-string or empty label as none", () => {
    for (const value of [undefined, null, 42, { evil: true }, "", "   ", " \u0007‮؜ "]) expect(cleanActorLabel(value)).toBeUndefined()
  })
})

describe("the actor header", () => {
  const sessionId = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"

  it("carries any text as ASCII, and reads back cleaned", () => {
    const value = screenActorHeader({ sessionId, device: "Gentrit’s 💻 デスク", name: "Fix 🚀 the naïve bug" })
    expect(value).toMatch(ascii)
    expect(read(value)).toEqual({ sessionId, device: "Gentrit’s 💻 デスク", name: "Fix 🚀 the naïve bug" })
  })

  it("stays within what a device reads, shortening the title before the device, never losing the session", () => {
    const cases = [
      { sessionId, device: "desk", name: "🚀".repeat(200) },
      { sessionId, device: "デ".repeat(200), name: "🚀".repeat(80) },
      { sessionId, device: "💻".repeat(300), name: "x" },
      { sessionId: "s".repeat(200), device: "デ".repeat(200), name: "名".repeat(200) },
    ]
    for (const actor of cases) {
      const value = screenActorHeader(actor)
      expect(value).toMatch(ascii)
      expect(value.length).toBeLessThanOrEqual(MAX_ACTOR_HEADER)
      const back = read(value)
      expect(back.sessionId).toBe(actor.sessionId)
      expect(back.device).toBeDefined()
      expect(actor.device.startsWith(back.device!.replace(/…$/, ""))).toBe(true)
    }
    // Room to spare: the title shrinks only as far as it must.
    const roomy = read(screenActorHeader({ sessionId, device: "desk", name: "🚀".repeat(200) }))
    expect([...roomy.name!].length).toBeGreaterThan(60)
  })

  it("names nobody for a header too long, not JSON, or with fields of the wrong kind", () => {
    expect(read(`{"sessionId":"${"s".repeat(MAX_ACTOR_HEADER)}"}`)).toEqual({})
    expect(read("not json")).toEqual({})
    expect(read(JSON.stringify({ sessionId: 7, device: ["x"], name: { a: 1 } }))).toEqual({})
    expect(read(JSON.stringify({ sessionId: "s".repeat(201) }))).toEqual({})
  })
})
