import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { toast } from "sonner"
import { authFetch } from "@/lib/auth"
import { useKillAll } from "../useKillAll"

vi.mock("@/lib/auth", () => ({ authFetch: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
const request = vi.mocked(authFetch)
const processes = [{ pid: 3, sessionId: "a", managed: true }, { pid: 4, managed: false }]
beforeEach(() => { vi.resetAllMocks() })

describe("emergency stop", () => {
  it("only previews managed work until explicit confirmation", async () => {
    request.mockResolvedValueOnce(Response.json(processes))
    const { result } = renderHook(useKillAll)
    await act(() => result.current.handleKillAll())
    expect(result.current.review?.processes).toEqual([processes[0]])
    act(() => result.current.cancelStop())
    await act(() => result.current.confirmStop())
    expect(request).toHaveBeenCalledTimes(1)
  })
  it("reports interrupt failures and surviving sessions even on a 200", async () => {
    request.mockResolvedValueOnce(Response.json(processes))
      .mockResolvedValueOnce(Response.json({ success: false, nativeInterruptFailures: 1 }))
      .mockResolvedValueOnce(Response.json(processes))
    const { result } = renderHook(useKillAll)
    await act(() => result.current.handleKillAll())
    await act(() => result.current.confirmStop())
    expect(request).toHaveBeenCalledWith("/api/kill-all", expect.objectContaining({ method: "POST" }))
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("1 failed"), expect.objectContaining({ description: "Still running: a" }))
    expect(result.current.killing).toBe(false)
  })
  it("does not proceed after a failed preview", async () => {
    request.mockRejectedValueOnce(new Error())
    const { result } = renderHook(useKillAll)
    await act(() => result.current.handleKillAll())
    expect(result.current.review).toBeNull()
    expect(toast.error).toHaveBeenCalled()
  })
})
