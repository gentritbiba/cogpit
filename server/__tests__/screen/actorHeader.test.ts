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

  it("keeps a usable title beside a long device name, and one behind characters that clean away", () => {
    const beside = read(screenActorHeader({ sessionId, device: "デ".repeat(200), name: "Fix the login bug" }))
    expect(beside).toMatchObject({ sessionId, name: "Fix the login bug" })
    expect("デ".repeat(200).startsWith(beside.device!)).toBe(true)
    expect(read(screenActorHeader({ sessionId, device: "desk", name: `${"\u061c".repeat(200)}Valid title` })))
      .toEqual({ sessionId, device: "desk", name: "Valid title" })
  })

  it("keeps a short title beside a device label that alone would fill the header, and shares the room between two long ones", () => {
    const fills = read(screenActorHeader({ sessionId, device: "💻".repeat(80), name: "Fix the login bug" }))
    expect(fills).toMatchObject({ sessionId, name: "Fix the login bug" })
    expect("💻".repeat(80).startsWith(fills.device!)).toBe(true)
    const both = read(screenActorHeader({ sessionId, device: "💻".repeat(80), name: "🚀".repeat(80) }))
    expect([...both.device!].length).toBeGreaterThan(30)
    expect([...both.name!].length).toBeGreaterThan(30)
  })

  it("gives the device the same label whatever the title, since it keys the agent's presence", () => {
    const device = (name: string) => read(screenActorHeader({ sessionId, device: "💻".repeat(80), name })).device
    expect(new Set(["", "Fix the login bug", "🚀".repeat(80), "名".repeat(200)].map(device)).size).toBe(1)
  })

  it("encodes a title as long as a whole first prompt without stalling", () => {
    const started = performance.now()
    const value = screenActorHeader({ sessionId, device: "desk", name: "word ".repeat(100_000) })
    expect(performance.now() - started).toBeLessThan(1_000)
    expect([...read(value).name!]).toHaveLength(80)
  })

  it("names nobody for a header too long, not JSON, or with fields of the wrong kind", () => {
    expect(read(`{"sessionId":"${"s".repeat(MAX_ACTOR_HEADER)}"}`)).toEqual({})
    expect(read("not json")).toEqual({})
    expect(read(JSON.stringify({ sessionId: 7, device: ["x"], name: { a: 1 } }))).toEqual({})
    expect(read(JSON.stringify({ sessionId: "s".repeat(201) }))).toEqual({})
  })
})
