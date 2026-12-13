/**
 * A WebSocket that reconnects with backoff until closed: the transport half the
 * Browser and Screen panels share. Text and binary messages go to separate
 * handlers; nothing is delivered after `close()`.
 */

export type ReconnectingSocketStatus = "connecting" | "connected" | "disconnected"

export interface ReconnectingSocketHandlers {
  /** `failures` counts the connections lost or refused in a row since the last open. */
  onStatus: (status: ReconnectingSocketStatus, failures: number) => void
  onText: (raw: string) => void
  /** `reply` answers on the connection the message came in on, and on no later one. */
  onBinary: (data: ArrayBuffer, reply: (data: string) => boolean) => void
}

export interface ReconnectingSocket {
  /** Sends on the open socket; false while there is none. */
  send: (data: string) => boolean
  /** Connect now and start the backoff over. */
  retry: () => void
  close: () => void
}

const INITIAL_RECONNECT_DELAY = 500
const MAX_RECONNECT_DELAY = 5000

export function openReconnectingSocket(url: string, handlers: ReconnectingSocketHandlers): ReconnectingSocket {
  let ws: WebSocket | null = null
  let alive = true
  let delay = INITIAL_RECONNECT_DELAY
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  function connect(): void {
    if (!alive || (ws && ws.readyState !== WebSocket.CLOSED)) return
    handlers.onStatus("connecting", failures)
    const socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    ws = socket

    socket.onopen = () => {
      if (!alive) {
        socket.close()
        return
      }
      delay = INITIAL_RECONNECT_DELAY
      failures = 0
      handlers.onStatus("connected", 0)
    }

    const reply = (data: string): boolean => {
      if (!alive || ws !== socket || socket.readyState !== WebSocket.OPEN) return false
      socket.send(data)
      return true
    }

    socket.onmessage = (event: MessageEvent) => {
      if (!alive) return
      if (typeof event.data === "string") handlers.onText(event.data)
      else if (event.data instanceof ArrayBuffer) handlers.onBinary(event.data, reply)
    }

    socket.onclose = () => {
      if (!alive || ws !== socket) return
      ws = null
      failures += 1
      handlers.onStatus("disconnected", failures)
      const wait = delay
      delay = Math.min(delay * 2, MAX_RECONNECT_DELAY)
      timer = setTimeout(connect, wait)
    }
  }

  function clearTimer(): void {
    if (timer) clearTimeout(timer)
    timer = null
  }

  connect()

  return {
    send(data) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(data)
      return true
    },
    retry() {
      clearTimer()
      delay = INITIAL_RECONNECT_DELAY
      connect()
    },
    close() {
      alive = false
      clearTimer()
      const socket = ws
      ws = null
      if (socket) {
        socket.onclose = null
        socket.close()
      }
    },
  }
}
