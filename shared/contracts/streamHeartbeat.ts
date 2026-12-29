/**
 * What every event stream sends on connect and then every `STREAM_HEARTBEAT_MS`,
 * busy or idle. It is a named event, not a comment, because an `EventSource`
 * never tells its page about comments, and a page that hears none for a while
 * knows its connection died without an error.
 */
export const STREAM_HEARTBEAT_EVENT = "heartbeat"
export const STREAM_HEARTBEAT_MS = 15_000
export const STREAM_HEARTBEAT_FRAME = `event: ${STREAM_HEARTBEAT_EVENT}\ndata: {}\n\n`
