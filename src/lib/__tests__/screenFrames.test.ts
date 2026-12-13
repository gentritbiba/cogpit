import { describe, expect, it } from "vitest"
import { encodeFrame } from "../../../shared/frames"
import { decodeScreenFrame } from "../../../shared/screen/frames"
import type { ScreenFrameHeader } from "../../../shared/screen/types"

const header: ScreenFrameHeader = {
  type: "frame", seq: 7, display: "DP-1", width: 1280, height: 720, sourceWidth: 2560, sourceHeight: 1440,
}

describe("screen frames", () => {
  it("round trips a header and its JPEG over the shared framing", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    const decoded = decodeScreenFrame(encodeFrame(header, jpeg))
    expect(decoded.header).toEqual(header)
    expect(Array.from(decoded.jpeg)).toEqual(Array.from(jpeg))
  })

  it("drops fields the header does not define", () => {
    const decoded = decodeScreenFrame(encodeFrame({ ...header, extra: true }, new Uint8Array()))
    expect(decoded.header).toEqual(header)
  })

  it.each([
    ["a browser header", { deviceWidth: 1, deviceHeight: 1, targetId: "t", ts: 1 }],
    ["another type", { ...header, type: "page" }],
    ["a fractional seq", { ...header, seq: 1.5 }],
    ["a missing display", { ...header, display: undefined }],
    ["a zero width", { ...header, width: 0 }],
    ["a string source height", { ...header, sourceHeight: "1440" }],
  ])("rejects %s", (_label, fields) => {
    expect(() => decodeScreenFrame(encodeFrame(fields, new Uint8Array()))).toThrow(Error)
  })

  it("rejects an array header and a truncated buffer", () => {
    expect(() => decodeScreenFrame(encodeFrame([1, 2], new Uint8Array()))).toThrow(Error)
    expect(() => decodeScreenFrame(new Uint8Array([0, 0, 0, 9, 1]))).toThrow(Error)
  })
})
