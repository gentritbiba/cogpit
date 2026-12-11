// Browser-safe: runs in the server and the viewer. No Buffer, no node imports.

/**
 * The binary framing the Browser and Screen panels share:
 * u32 big-endian header length, UTF-8 JSON header, JPEG bytes.
 * Each panel brings its own header and the parser that validates it.
 */

export interface DecodedFrame<Header> {
  header: Header
  jpeg: Uint8Array
}

/** Validates a header that parsed as a JSON object; throws when a field is missing or has the wrong type. */
export type FrameHeaderParser<Header> = (fields: Record<string, unknown>) => Header

const HEADER_LENGTH_BYTES = 4
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function encodeFrame(header: object, jpeg: Uint8Array): Uint8Array {
  const headerBytes = encoder.encode(JSON.stringify(header))
  const frame = new Uint8Array(HEADER_LENGTH_BYTES + headerBytes.length + jpeg.length)
  new DataView(frame.buffer).setUint32(0, headerBytes.length)
  frame.set(headerBytes, HEADER_LENGTH_BYTES)
  frame.set(jpeg, HEADER_LENGTH_BYTES + headerBytes.length)
  return frame
}

/** Throws on a truncated buffer or a malformed header. `jpeg` is a view over `buffer`, not a copy. */
export function decodeFrame<Header>(buffer: Uint8Array, parseHeader: FrameHeaderParser<Header>): DecodedFrame<Header> {
  if (buffer.byteLength < HEADER_LENGTH_BYTES) throw new Error("Frame truncated before header length")
  const headerLength = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0)
  const jpegStart = HEADER_LENGTH_BYTES + headerLength
  if (buffer.byteLength < jpegStart) throw new Error("Frame truncated inside header")
  const fields = headerFields(decoder.decode(buffer.subarray(HEADER_LENGTH_BYTES, jpegStart)))
  return { header: parseHeader(fields), jpeg: buffer.subarray(jpegStart) }
}

function headerFields(json: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error("Frame header is not valid JSON")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Frame header is not an object")
  return parsed as Record<string, unknown>
}
