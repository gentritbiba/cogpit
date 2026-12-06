import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import { __resetIdentityForTest, deviceScopedKey, setActiveIdentity } from "@/lib/device"
import { useSimpleView } from "@/lib/simpleView"
import { ALL_CAPABILITIES, type MeResponse, NO_CAPABILITIES } from "../../../shared/contracts/identity"

function signIn(id: string, capabilities = NO_CAPABILITIES) {
  const me: MeResponse = { authenticated: true, edition: "team", user: { id, username: id, displayName: id }, capabilities }
  setActiveIdentity(id)
  setMe(me)
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  __resetCapabilitiesForTest()
  __resetIdentityForTest()
  vi.restoreAllMocks()
})

describe("useSimpleView", () => {
  it("starts on for an account that does not run the server, off for everyone else", () => {
    const { result } = renderHook(() => useSimpleView())
    expect(result.current[0]).toBe(false)

    act(() => signIn("member"))
    expect(result.current[0]).toBe(true)

    act(() => signIn("owner", ALL_CAPABILITIES))
    expect(result.current[0]).toBe(false)
  })

  it("follows a choice wherever it is shown, and keeps it for the next visit", () => {
    signIn("owner-who-chose", ALL_CAPABILITIES)
    const toggle = renderHook(() => useSimpleView())
    const follower = renderHook(() => useSimpleView())

    act(() => toggle.result.current[1](true))
    expect(follower.result.current[0]).toBe(true)
    expect(localStorage.getItem(deviceScopedKey("cogpit:simple-view"))).toBe("1")

    toggle.unmount()
    follower.unmount()
    expect(renderHook(() => useSimpleView()).result.current[0]).toBe(true)
  })

  it("keeps each account's choice to itself", () => {
    signIn("amanda")
    const { result, rerender } = renderHook(() => useSimpleView())
    act(() => result.current[1](false))
    expect(result.current[0]).toBe(false)

    act(() => signIn("bob"))
    rerender()
    expect(result.current[0]).toBe(true)

    act(() => signIn("amanda"))
    rerender()
    expect(result.current[0]).toBe(false)
  })

  it("takes another tab's choice", () => {
    signIn("two-tabs")
    const { result } = renderHook(() => useSimpleView())
    expect(result.current[0]).toBe(true)

    act(() => {
      localStorage.setItem(deviceScopedKey("cogpit:simple-view"), "0")
      window.dispatchEvent(new StorageEvent("storage"))
    })

    expect(result.current[0]).toBe(false)
  })

  it("holds a choice storage cannot keep", () => {
    signIn("no-storage")
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full") })
    const { result } = renderHook(() => useSimpleView())

    act(() => result.current[1](false))

    expect(result.current[0]).toBe(false)
  })
})
