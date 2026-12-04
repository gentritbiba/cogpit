import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({ authFetch: vi.fn() }))
vi.mock("@/lib/auth", () => ({ authFetch: mocks.authFetch }))

import { useJsonResource } from "../useJsonResource"

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe("useJsonResource", () => {
  beforeEach(() => {
    mocks.authFetch.mockReset()
  })

  it("loads from the active device and refreshes on demand", async () => {
    mocks.authFetch.mockResolvedValueOnce(json({ n: 1 })).mockResolvedValueOnce(json({ n: 2 }))
    const { result } = renderHook(() => useJsonResource<{ n: number }>("/api/thing"))

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }))
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.data).toEqual({ n: 2 }))
    expect(mocks.authFetch).toHaveBeenCalledWith("/api/thing", expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it("reports the route's error and keeps the last answer for the same path", async () => {
    mocks.authFetch.mockResolvedValueOnce(json({ n: 1 })).mockResolvedValueOnce(json({ error: "Nope" }, 500))
    const { result } = renderHook(() => useJsonResource<{ n: number }>("/api/thing"))
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }))

    act(() => result.current.refresh())

    await waitFor(() => expect(result.current.error).toBe("Nope"))
    expect(result.current.data).toEqual({ n: 1 })
  })

  it("does not show one path's answer for another path that failed", async () => {
    mocks.authFetch.mockResolvedValueOnce(json({ n: 1 })).mockResolvedValueOnce(json({}, 400))
    const { result, rerender } = renderHook(({ path }) => useJsonResource<{ n: number }>(path), {
      initialProps: { path: "/api/thing?range=a" },
    })
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }))

    rerender({ path: "/api/thing?range=b" })

    await waitFor(() => expect(result.current.error).toBe("Request failed (400)"))
    expect(result.current.data).toBeNull()
  })

  it("shows a change at once, and lets no read from before it land", async () => {
    let answerOld!: (res: Response) => void
    mocks.authFetch
      .mockResolvedValueOnce(json({ n: 1, name: "a" }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { answerOld = resolve }))
    const { result } = renderHook(() => useJsonResource<{ n: number; name: string }>("/api/thing"))
    await waitFor(() => expect(result.current.data).toEqual({ n: 1, name: "a" }))
    act(() => result.current.refresh())

    act(() => result.current.replace((current) => ({ ...current, n: 2 })))
    await act(async () => answerOld(json({ n: 1, name: "b" })))
    expect(result.current.data).toEqual({ n: 2, name: "a" })

    act(() => result.current.replace({ n: 3, name: "c" }))
    expect(result.current.data).toEqual({ n: 3, name: "c" })
  })

  it("tells a server that cannot serve it right now from one that failed", async () => {
    mocks.authFetch.mockResolvedValueOnce(json({ error: "Connections are off" }, 503)).mockResolvedValueOnce(json({ error: "Nope" }, 500))
    const { result } = renderHook(() => useJsonResource("/api/thing"))

    await waitFor(() => expect(result.current.error).toBe("Connections are off"))
    expect(result.current.unavailable).toBe(true)
    act(() => result.current.refresh())

    await waitFor(() => expect(result.current.error).toBe("Nope"))
    expect(result.current.unavailable).toBe(false)
  })

  it("treats the app shell served for an unknown route as an error", async () => {
    mocks.authFetch.mockResolvedValue(new Response("<!doctype html>", { status: 200 }))
    const { result } = renderHook(() => useJsonResource("/api/missing"))

    await waitFor(() => expect(result.current.error).toBe("The server returned an unexpected response"))
    expect(result.current.data).toBeNull()
  })
})
