// Browser-safe: runs in the server and the viewer. No Buffer, no node imports.

import { decodeFrame, type DecodedFrame } from "../frames"
import type { ScreenFrameHeader } from "./types"

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function parseScreenHeader(fields: Record<string, unknown>): ScreenFrameHeader {
  const { type, seq, display, width, height, sourceWidth, sourceHeight } = fields
  if (
    type !== "frame" || typeof seq !== "number" || !Number.isInteger(seq) || typeof display !== "string"
    || !isSize(width) || !isSize(height) || !isSize(sourceWidth) || !isSize(sourceHeight)
  ) {
    throw new Error("Screen frame header is missing fields")
  }
  return { type, seq, display, width, height, sourceWidth, sourceHeight }
}

/** A `/__screen` binary frame. Throws on a truncated buffer or a malformed header. */
export function decodeScreenFrame(buffer: Uint8Array): DecodedFrame<ScreenFrameHeader> {
  return decodeFrame(buffer, parseScreenHeader)
}
