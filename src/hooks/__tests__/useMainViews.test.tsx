import { act, renderHook } from "@testing-library/react"
import { Users } from "lucide-react"
import { afterEach, describe, expect, it } from "vitest"
import { CONNECTIONS_VIEW, CONNECTIONS_VIEW_ID } from "@/components/connections/registration"
import type { EditionMainView } from "@/edition/contract"
import { __installEditionUiForTest, __resetEditionUiForTest } from "@/edition/registry"
import { __resetCapabilitiesForTest, setMe } from "@/lib/capabilities"
import { type MeResponse, NO_CAPABILITIES } from "../../../shared/contracts/identity"
import { useCoreMainViews, useMainView, useMainViews } from "../useMainViews"

const MEMBER: MeResponse = {
  authenticated: true,
  edition: "team",
  user: { id: "u_bob", username: "bob", displayName: "Bob" },
  capabilities: { ...NO_CAPABILITIES, manageWidgets: true },
}

function mainView(id: string, isAvailable: EditionMainView["isAvailable"]): EditionMainView {
  return { id, label: id, icon: Users, keywords: id, isAvailable, Component: () => null }
}

afterEach(() => {
  __resetEditionUiForTest()
  __resetCapabilitiesForTest()
})

describe("useMainViews", () => {
  it("offers core's own Connections without an edition UI, once it knows who is asking", () => {
    const { result } = renderHook(() => useMainViews())
    expect(result.current).toEqual([CONNECTIONS_VIEW])

    act(() => setMe(null))

    expect(result.current).toEqual([])
  })

  it("offers the installed views the active identity may open, then core's, again as it changes", () => {
    const always = mainView("always", () => true)
    const managers = mainView("managers", (identity) => identity.can("configWrite"))
    __installEditionUiForTest({ mainViews: [always, managers] })
    const { result } = renderHook(() => useMainViews())
    expect(result.current).toEqual([always, managers, CONNECTIONS_VIEW])

    act(() => setMe(MEMBER))

    expect(result.current).toEqual([always, CONNECTIONS_VIEW])
  })
})

describe("useCoreMainViews", () => {
  it("offers only core's own views, for the rail", () => {
    __installEditionUiForTest({ mainViews: [mainView("always", () => true)] })
    const { result } = renderHook(() => useCoreMainViews())
    expect(result.current).toEqual([CONNECTIONS_VIEW])

    act(() => setMe(null))

    expect(result.current).toEqual([])
  })
})

describe("useMainView", () => {
  it("names the view by id while the active identity may open it", () => {
    const managers = mainView("managers", (identity) => identity.can("configWrite"))
    __installEditionUiForTest({ mainViews: [managers] })
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useMainView(id), {
      initialProps: { id: "managers" as string | null },
    })
    expect(result.current).toBe(managers)

    rerender({ id: null })
    expect(result.current).toBeNull()

    rerender({ id: "managers" })
    act(() => setMe(MEMBER))
    expect(result.current).toBeNull()
  })

  it("names core's own views by id too", () => {
    expect(renderHook(() => useMainView(CONNECTIONS_VIEW_ID)).result.current).toBe(CONNECTIONS_VIEW)
  })

  it("names nothing for an id nothing registered", () => {
    const { result } = renderHook(() => useMainView("reports"))

    expect(result.current).toBeNull()
  })
})
