import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createFrameSink } from "../frameSink"

interface FakeBitmap { close: ReturnType<typeof vi.fn> }

describe("createFrameSink", () => {
  let resolvers: Array<(bitmap: ImageBitmap) => void>

  beforeEach(() => {
    vi.useFakeTimers()
    resolvers = []
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise<ImageBitmap>((resolve) => resolvers.push(resolve))))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function bitmap(): FakeBitmap {
    return { close: vi.fn() }
  }

  async function decode(index: number, value: FakeBitmap): Promise<void> {
    resolvers[index](value as unknown as ImageBitmap)
    await Promise.resolve()
    await Promise.resolve()
  }

  it("shows frames in arrival order and frees one that decodes too late", async () => {
    const shown: unknown[] = []
    const settled = vi.fn()
    const sink = createFrameSink<{ bitmap: ImageBitmap }>((frame) => shown.push(frame.bitmap))
    sink.push(new Uint8Array([1]), (b) => ({ bitmap: b }), settled)
    sink.push(new Uint8Array([2]), (b) => ({ bitmap: b }), settled)
    const [older, newer] = [bitmap(), bitmap()]
    await decode(1, newer)
    await decode(0, older)
    expect(shown).toEqual([newer])
    expect(older.close).toHaveBeenCalled()
    expect(settled).toHaveBeenCalledTimes(2)
  })

  it("frees a replaced frame a moment later, painted or not", async () => {
    const sink = createFrameSink<{ bitmap: ImageBitmap }>(() => {})
    sink.push(new Uint8Array([1]), (b) => ({ bitmap: b }))
    const first = bitmap()
    await decode(0, first)
    sink.push(new Uint8Array([2]), (b) => ({ bitmap: b }))
    const second = bitmap()
    await decode(1, second)
    expect(first.close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000)
    expect(first.close).toHaveBeenCalled()
    expect(second.close).not.toHaveBeenCalled()
  })

  it("frees whatever resolves after close", async () => {
    const show = vi.fn()
    const sink = createFrameSink<{ bitmap: ImageBitmap }>(show)
    sink.push(new Uint8Array([1]), (b) => ({ bitmap: b }))
    sink.close()
    const late = bitmap()
    await decode(0, late)
    expect(show).not.toHaveBeenCalled()
    expect(late.close).toHaveBeenCalled()
  })
})
