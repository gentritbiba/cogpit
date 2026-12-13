import { useCallback, useEffect, useRef, useState } from "react"
import { createFrameSink, releaseFrame } from "@/lib/frameSink"
import { openReconnectingSocket, type ReconnectingSocket } from "@/lib/reconnectingSocket"
import { isScreenHostState, screenSocketUrl } from "@/lib/screenApi"
import { decodeScreenFrame } from "../../shared/screen/frames"
import type {
  ScreenClientMessage,
  ScreenCoreStatus,
  ScreenDisplay,
  ScreenErrorCode,
  ScreenFrameHeader,
  ScreenHostState,
  ScreenInputEvent,
  ScreenServerMessage,
} from "../../shared/screen/types"

/**
 * The viewer half of `/__screen`: JPEG frames one way, JSON state both ways.
 * Every frame is acknowledged once decoded, which is what lets the core send
 * the next one, so a slow viewer gets fewer frames rather than a backlog.
 */

/** `stopped`: the person at that computer ended the capture (`SCREEN_STOPPED`); nothing reconnects until `retry`. */
export type ScreenSocketStatus = "idle" | "connecting" | "connected" | "disconnected" | "stopped"

/** A decoded frame. Whoever paints it releases it (`releaseFrame`). */
export interface ScreenFrame {
  bitmap: ImageBitmap
  header: ScreenFrameHeader
  /** The connection it came in on; see `UseScreenSocket.connection`. */
  connection: number
}

export interface ScreenSocketError {
  code: ScreenErrorCode
  message: string
  /** The display this connection was last configured to show when it came; null for the core's default, the primary. */
  display: string | null
}

export interface UseScreenSocket {
  status: ScreenSocketStatus
  /** Counts connections opened; a frame from an earlier one shows a picture input must not be aimed at. */
  connection: number
  /** Connections lost in a row since the last one opened. */
  failures: number
  hello: ScreenCoreStatus | null
  displays: ScreenDisplay[]
  hostState: ScreenHostState | null
  frame: ScreenFrame | null
  error: ScreenSocketError | null
  send: (message: ScreenClientMessage) => void
  input: (events: ScreenInputEvent[]) => void
  retry: () => void
  /** Open a fresh socket, even while this one is connected. */
  reconnect: () => void
}

const NO_DISPLAYS: ScreenDisplay[] = []

function parseServerMessage(raw: string): ScreenServerMessage | null {
  try {
    const message = JSON.parse(raw) as ScreenServerMessage | null
    return message && typeof message === "object" && typeof message.type === "string" ? message : null
  } catch {
    return null
  }
}

/** `deviceId` null keeps the socket closed. */
export function useScreenSocket(deviceId: string | null): UseScreenSocket {
  const [status, setStatus] = useState<ScreenSocketStatus>("idle")
  const [failures, setFailures] = useState(0)
  const [connection, setConnection] = useState(0)
  const [hello, setHello] = useState<ScreenCoreStatus | null>(null)
  const [displays, setDisplays] = useState<ScreenDisplay[]>(NO_DISPLAYS)
  const [hostState, setHostState] = useState<ScreenHostState | null>(null)
  const [frame, setFrame] = useState<ScreenFrame | null>(null)
  const [error, setError] = useState<ScreenSocketError | null>(null)
  const socketRef = useRef<ReconnectingSocket | null>(null)
  const stoppedRef = useRef(false)
  const configuredRef = useRef<string | null>(null)
  /** Bumped by `reconnect`, and by `retry` after a stop, which opens a fresh socket. */
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    stoppedRef.current = false
    setHello(null)
    setDisplays(NO_DISPLAYS)
    setHostState(null)
    setFrame(null)
    setError(null)
    setFailures(0)
    if (deviceId === null) {
      setStatus("idle")
      return
    }

    let opened = 0
    /** Messages in socket order, so a slow decode is placed before or after an error. */
    let received = 0
    let errorAt = 0
    let shown: ScreenFrame | null = null
    const publish = (next: ScreenFrame) => {
      shown = next
      setFrame(next)
    }
    // One sink per connection: a decode still running when it drops never becomes the picture.
    let sink = createFrameSink<ScreenFrame>(publish)

    function receiveFrame(buffer: ArrayBuffer, reply: (data: string) => boolean): void {
      let decoded: ReturnType<typeof decodeScreenFrame>
      try {
        decoded = decodeScreenFrame(new Uint8Array(buffer))
      } catch {
        return
      }
      const { header } = decoded
      const from = opened
      const arrived = ++received
      sink.push(decoded.jpeg, (bitmap) => {
        // The core sends a frame after an error once it has recovered.
        if (arrived > errorAt) setError(null)
        return { bitmap, header, connection: from }
      }, () => {
        reply(JSON.stringify({ type: "ack", seq: header.seq } satisfies ScreenClientMessage))
      })
    }

    function receiveText(raw: string): void {
      received += 1
      const message = parseServerMessage(raw)
      if (!message) return
      switch (message.type) {
        case "hello":
          setHello(message.status)
          setDisplays(message.status.displays)
          setError(null)
          break
        case "displays":
          setDisplays(message.displays)
          break
        case "state":
          if (isScreenHostState(message.state)) setHostState(message.state)
          break
        case "error":
          errorAt = received
          setError({ code: message.code, message: message.message, display: configuredRef.current })
          if (message.code === "SCREEN_STOPPED") {
            stoppedRef.current = true
            sink.close()
            socket.close()
            setStatus("stopped")
          }
          break
      }
    }

    const socket = openReconnectingSocket(screenSocketUrl(deviceId), {
      onStatus: (next, lost) => {
        if (next === "connected") {
          configuredRef.current = null
          setConnection(++opened)
        }
        if (next === "disconnected") {
          sink.close()
          sink = createFrameSink<ScreenFrame>(publish)
        }
        setStatus(next)
        setFailures(lost)
      },
      onText: receiveText,
      onBinary: receiveFrame,
    })
    socketRef.current = socket

    return () => {
      sink.close()
      socket.close()
      socketRef.current = null
      releaseFrame(shown)
    }
  }, [deviceId, attempt])

  const send = useCallback((message: ScreenClientMessage) => {
    if (socketRef.current?.send(JSON.stringify(message)) && message.type === "configure" && message.display !== undefined) {
      configuredRef.current = message.display
    }
  }, [])
  const input = useCallback((events: ScreenInputEvent[]) => {
    if (events.length > 0) socketRef.current?.send(JSON.stringify({ type: "input", events } satisfies ScreenClientMessage))
  }, [])
  const reconnect = useCallback(() => setAttempt((value) => value + 1), [])
  const retry = useCallback(() => {
    if (stoppedRef.current) reconnect()
    else socketRef.current?.retry()
  }, [reconnect])

  return { status, connection, failures, hello, displays, hostState, frame, error, send, input, retry, reconnect }
}
