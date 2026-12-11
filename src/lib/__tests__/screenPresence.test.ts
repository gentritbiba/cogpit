import { describe, expect, it } from "vitest"
import { presenceName, presenceSentence } from "../../../shared/screen/presence"
import type { ScreenPresence } from "../../../shared/screen/types"

function who(label: string, control: boolean, extra: Partial<ScreenPresence> = {}): ScreenPresence {
  return { kind: "person", label, since: "2026-12-10T10:00:00Z", control, ...extra }
}

describe("screen presence wording", () => {
  it("names the device a viewer came from", () => {
    expect(presenceName(who("Ana", false, { device: "Laptop" }))).toBe("Ana (Laptop)")
    expect(presenceName(who("Ana", false))).toBe("Ana")
  })

  it("names a device once when it is the viewer's name", () => {
    expect(presenceName(who("qa-hub-A", false, { device: "qa-hub-A" }))).toBe("qa-hub-A")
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
