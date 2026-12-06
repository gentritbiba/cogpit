import { RequestError } from "./http"

export interface SseParser {
  /** The data of each event these bytes complete. */
  push(chunk: Uint8Array): string[]
}

/** Server-sent events, whatever chunks they arrive in. Only plain messages count; an event over `maxLength` characters fails. */
export function createSseParser(maxLength: number): SseParser {
  const decoder = new TextDecoder()
  let line: string[] = []
  let lineLength = 0
  let data: string[] = []
  let dataLength = 0
  let type = ""
  let afterCarriageReturn = false

  function endEvent(events: string[]): void {
    if (data.length > 0 && (type === "" || type === "message")) events.push(data.join("\n"))
    data = []
    dataLength = 0
    type = ""
  }

  function endLine(text: string, events: string[]): void {
    if (text === "") return endEvent(events)
    const colon = text.indexOf(":")
    if (colon === 0) return
    const field = colon < 0 ? text : text.slice(0, colon)
    const rest = colon < 0 ? "" : text.slice(colon + 1)
    const value = rest.startsWith(" ") ? rest.slice(1) : rest
    if (field === "event") type = value
    if (field !== "data") return
    data.push(value)
    dataLength += value.length
  }

  return {
    push(chunk) {
      let text = decoder.decode(chunk, { stream: true })
      if (text === "") return []
      // A line feed that only completes the CRLF the last chunk ended in the middle of.
      if (afterCarriageReturn && text.startsWith("\n")) text = text.slice(1)
      afterCarriageReturn = text.endsWith("\r")

      const events: string[] = []
      const lineEnd = /\r\n|\n|\r/g
      let start = 0
      for (let match = lineEnd.exec(text); match; match = lineEnd.exec(text)) {
        endLine(line.join("") + text.slice(start, match.index), events)
        line = []
        lineLength = 0
        start = lineEnd.lastIndex
      }
      const rest = text.slice(start)
      if (rest !== "") line.push(rest)
      lineLength += rest.length
      if (lineLength + dataLength > maxLength) throw new RequestError("too-large")
      return events
    },
  }
}
