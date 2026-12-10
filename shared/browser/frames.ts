// Browser-safe: runs in the server and the viewer. No Buffer, no node imports.

import { decodeFrame as decodeWith, type DecodedFrame } from "../frames"

export { encodeFrame } from "../frames"

/**
 * Sent ahead of every JPEG so the viewer can map pointer input back to page
 * pixels. Every field is required: the encoder fills the ones Chromium omits
 * with `pageScaleFactor: 1` and zero offsets, so the viewer never guesses.
 */
export interface FrameHeader {
  deviceWidth: number
  deviceHeight: number
  pageScaleFactor: number
  offsetTop: number
  scrollOffsetX: number
  scrollOffsetY: number
  targetId: string
  ts: number
}

/** Throws on a truncated buffer or a malformed header. `jpeg` is a view over `buffer`, not a copy. */
export function decodeFrame(buffer: Uint8Array): DecodedFrame<FrameHeader> {
  return decodeWith(buffer, parseHeader)
}

function parseHeader(fields: Record<string, unknown>): FrameHeader {
  const {
    deviceWidth, deviceHeight, pageScaleFactor, offsetTop, scrollOffsetX, scrollOffsetY, targetId, ts,
  } = fields as Partial<FrameHeader>
  if (
    typeof deviceWidth !== "number" || typeof deviceHeight !== "number"
    || typeof pageScaleFactor !== "number" || typeof offsetTop !== "number"
    || typeof scrollOffsetX !== "number" || typeof scrollOffsetY !== "number"
    || typeof targetId !== "string" || typeof ts !== "number"
  ) {
    throw new Error("Frame header is missing fields")
  }
  return { deviceWidth, deviceHeight, pageScaleFactor, offsetTop, scrollOffsetX, scrollOffsetY, targetId, ts }
}
