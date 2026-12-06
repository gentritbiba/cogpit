import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import { type MeResponse, NO_CAPABILITIES } from "../../../shared/contracts/identity"
import type { EditionUi } from "../contract"
import { useEditionIdentity, useEditionUi } from "../hooks"
import { PERSONAL_UI } from "../personal"
import { __installEditionUiForTest, __resetEditionUiForTest } from "../registry"

const MEMBER: MeResponse = {
  authenticated: true,
  edition: "team",
  user: { id: "u_bob", username: "bob", displayName: "Bob" },
  capabilities: { ...NO_CAPABILITIES, manageWidgets: true },
}

afterEach(() => {
  __resetEditionUiForTest()
  __resetCapabilitiesForTest()
})

describe("useEditionUi", () => {
  it("renders personal slots, then an edition's once it installs under the mounted component", () => {
    const { result } = renderHook(() => useEditionUi())
    expect(result.current).toBe(PERSONAL_UI)

    const ui: EditionUi = { mainViews: [] }
    act(() => __installEditionUiForTest(ui))

    expect(result.current).toBe(ui)
  })
})

describe("useEditionIdentity", () => {
  it("reads the active device's edition, user and capabilities", () => {
    const { result } = renderHook(() => useEditionIdentity())
    expect(result.current.edition).toBe("personal")
    expect(result.current.can("terminal")).toBe(true)

    act(() => setMe(MEMBER))

    expect(result.current).toMatchObject({ edition: "team", user: MEMBER.user, hubUser: MEMBER.user })
    expect(result.current.can("terminal")).toBe(false)
    expect(result.current.can("manageWidgets")).toBe(true)
  })

  it("holds no capability the server does not report", () => {
    const { result } = renderHook(() => useEditionIdentity())

    expect(result.current.can("launchRockets")).toBe(false)
  })

  it("keeps one snapshot until the identity changes", () => {
    const { result, rerender } = renderHook(() => useEditionIdentity())
    const first = result.current

    rerender()
    expect(result.current).toBe(first)

    act(() => setMe(MEMBER))
    expect(result.current).not.toBe(first)
  })
})
