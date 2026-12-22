import { describe, it, expect, vi } from "vitest"
import { cn, copyToClipboard, getEffortOptions, getFastServiceTierOption, getModelOptions, normalizeEffortForAgent } from "../utils"

const claude = getModelOptions("claude")
const codex = getModelOptions("codex")

describe("getFastServiceTierOption", () => {
  it("never takes Codex's ultrafast tier for Fast", () => {
    const tiers = [{ value: "ultrafast", label: "Ultrafast" }, { value: "priority", label: "Fast" }]
    const options = [{ value: "gpt-6.2-sol", label: "GPT-6.2 Sol", serviceTiers: tiers }]
    expect(getFastServiceTierOption(options, "gpt-6.2-sol")?.value).toBe("priority")
    expect(getFastServiceTierOption([{ ...options[0], serviceTiers: tiers.slice(0, 1) }], "gpt-6.2-sol")).toBeUndefined()
  })
})

describe("cn", () => {
  it("merges simple class names", () => {
    expect(cn("foo", "bar")).toBe("foo bar")
  })

  it("handles conditional classes", () => {
    const showHidden = false
    expect(cn("base", showHidden && "hidden", "visible")).toBe("base visible")
  })

  it("merges tailwind conflicting classes (last wins)", () => {
    expect(cn("p-4", "p-2")).toBe("p-2")
  })

  it("handles undefined and null values", () => {
    expect(cn("foo", undefined, null, "bar")).toBe("foo bar")
  })

  it("returns empty string for no args", () => {
    expect(cn()).toBe("")
  })

  it("handles array inputs", () => {
    expect(cn(["foo", "bar"])).toBe("foo bar")
  })

  it("merges conflicting tailwind color classes", () => {
    expect(cn("text-red-500", "text-blue-500")).toBe("text-blue-500")
  })
})

describe("getEffortOptions", () => {
  it("uses the selected model's supported reasoning efforts", () => {
    expect(getEffortOptions("claude", claude).map((option) => option.value)).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ])
    expect(getEffortOptions("codex", codex, "gpt-6-sol").map((option) => option.value)).toEqual([
      "low", "medium", "high", "xhigh", "max", "ultra",
    ])
    expect(getEffortOptions("codex", codex, "gpt-5.6-luna").map((option) => option.value)).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ])
  })
})

describe("normalizeEffortForAgent", () => {
  it("keeps max for claude", () => {
    expect(normalizeEffortForAgent("claude", claude, "max")).toBe("max")
  })

  it("keeps xhigh for codex", () => {
    expect(normalizeEffortForAgent("codex", codex, "xhigh")).toBe("xhigh")
  })

  it("keeps xhigh for claude now that the CLI supports it", () => {
    expect(normalizeEffortForAgent("claude", claude, "xhigh")).toBe("xhigh")
  })

  it("falls back to high for unsupported efforts", () => {
    expect(normalizeEffortForAgent("claude", claude, "bogus")).toBe("high")
  })

  it("uses the model-recommended effort when no override is selected", () => {
    expect(normalizeEffortForAgent("codex", codex, "", "gpt-6.1-sol")).toBe("low")
    expect(normalizeEffortForAgent("codex", codex, "", "gpt-6-astra")).toBe("medium")
  })

  it("drops Ultra when the selected model does not support it", () => {
    expect(normalizeEffortForAgent("codex", codex, "ultra", "gpt-5.6-luna")).toBe("medium")
  })
})

describe("copyToClipboard", () => {
  it("gives focus back after falling back to execCommand", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("denied")) } })
    document.execCommand = vi.fn(() => true)
    // jsdom's `select` is inert; a real one takes focus, which is the whole point.
    vi.spyOn(HTMLTextAreaElement.prototype, "select").mockImplementation(function (this: HTMLTextAreaElement) {
      this.focus()
    })
    const canvas = document.createElement("canvas")
    canvas.tabIndex = 0
    document.body.appendChild(canvas)
    canvas.focus()

    await expect(copyToClipboard("selected words")).resolves.toBe(true)

    expect(document.activeElement).toBe(canvas)
    canvas.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
})
