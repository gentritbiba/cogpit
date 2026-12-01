import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createProvidedSlot } from "@/lib/providedSlot"

describe("createProvidedSlot", () => {
  it("gives what is provided until it is withdrawn, to readers already mounted too", () => {
    const slot = createProvidedSlot<string>()
    const { result } = renderHook(() => slot.useProvided())
    expect([slot.get(), result.current]).toEqual([null, null])

    let withdraw!: () => void
    act(() => { withdraw = slot.provide("first") })
    expect([slot.get(), result.current]).toEqual(["first", "first"])

    act(() => withdraw())
    expect([slot.get(), result.current]).toEqual([null, null])
  })

  it("keeps a newer provider's value when an older one withdraws", () => {
    const slot = createProvidedSlot<string>()
    const withdrawFirst = slot.provide("first")
    slot.provide("second")

    withdrawFirst()

    expect(slot.get()).toBe("second")
  })
})
