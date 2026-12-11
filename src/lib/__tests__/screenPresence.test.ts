import { describe, expect, it } from "vitest"
import { groupPresence, presenceSentence } from "../../../shared/screen/presence"
import type { ScreenPresence } from "../../../shared/screen/types"

function who(label: string, control: boolean, extra: Partial<ScreenPresence> = {}): ScreenPresence {
  return { kind: "person", label, since: "2026-12-10T10:00:00Z", control, ...extra }
}

describe("screen presence wording", () => {
  const names = (presence: ScreenPresence[]) => groupPresence(presence).map((group) => group.name)

  it("names the device a viewer came from", () => {
    expect(names([who("Ana", false, { device: "Laptop" }), who("Ben", false)])).toEqual(["Ana (Laptop)", "Ben"])
  })

  it("names a device once when it is the viewer's name", () => {
    expect(names([who("qa-hub-A", false, { device: "qa-hub-A" })])).toEqual(["qa-hub-A"])
  })

  it("counts the same viewer once per role, with a key of its own", () => {
    const groups = groupPresence([
      who("this computer", false),
      who("this computer", false),
      who("this computer", true),
      who("Agent 1", true, { kind: "agent", sessionId: "a" }),
    ])
    expect(groups.map((group) => group.name)).toEqual(["this computer (2 windows)", "this computer", "Agent 1"])
    expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length)
    expect(presenceSentence([who("this computer", false), who("this computer", false)]))
      .toBe("Your screen is being watched by this computer (2 windows)")
  })

  it("keeps viewers from different devices apart, even when their names read the same", () => {
    const groups = groupPresence([
      who("Review", false, { kind: "agent", sessionId: "s", device: "Laptop" }),
      who("Review (Laptop)", false, { kind: "agent", sessionId: "s", device: "Review (Laptop)" }),
    ])
    expect(groups).toHaveLength(2)
    expect(new Set(groups.map((group) => group.key)).size).toBe(2)
  })

  it("says who watches", () => {
    expect(presenceSentence([who("Ana", false)])).toBe("Your screen is being watched by Ana")
    expect(presenceSentence([who("Ana", false), who("Ben", false), who("Cy", false)]))
      .toBe("Your screen is being watched by Ana, Ben and Cy")
  })

  it("puts control first and watching after", () => {
    expect(presenceSentence([who("Ana", false), who("review agent", true, { kind: "agent" })]))
      .toBe("Your screen is being controlled by review agent and watched by Ana")
    expect(presenceSentence([who("Ana", true), who("Ben", true)])).toBe("Your screen is being controlled by Ana and Ben")
  })
})
