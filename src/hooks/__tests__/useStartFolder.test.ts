import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ fetchStartFolder: vi.fn() }))
vi.mock("@/lib/folders", () => ({ fetchStartFolder: mocks.fetchStartFolder }))

import { useStartFolder } from "@/hooks/useStartFolder"

beforeEach(() => { mocks.fetchStartFolder.mockReset() })
afterEach(() => window.history.replaceState(null, "", "/"))

describe("useStartFolder", () => {
  it("asks only once it is needed", async () => {
    mocks.fetchStartFolder.mockResolvedValue("/home/me/work")
    const { result, rerender } = renderHook((enabled: boolean) => useStartFolder(enabled), { initialProps: false })
    expect(mocks.fetchStartFolder).not.toHaveBeenCalled()

    rerender(true)

    await waitFor(() => expect(result.current).toBe("/home/me/work"))
  })

  it("names none where the server leaves the choice open, or cannot be asked", async () => {
    mocks.fetchStartFolder.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("offline"))
    const open = renderHook(() => useStartFolder(true))
    const offline = renderHook(() => useStartFolder(true))

    await act(async () => {})

    expect(mocks.fetchStartFolder).toHaveBeenCalledTimes(2)
    expect([open.result.current, offline.result.current]).toEqual([null, null])
  })

  it("never shows one machine's folder for another", async () => {
    mocks.fetchStartFolder.mockResolvedValueOnce("/local/work").mockReturnValueOnce(new Promise(() => {}))
    const { result, rerender } = renderHook(() => useStartFolder(true))
    await waitFor(() => expect(result.current).toBe("/local/work"))

    act(() => window.history.replaceState(null, "", "/d/box/"))
    rerender()

    expect(result.current).toBeNull()
  })
})
