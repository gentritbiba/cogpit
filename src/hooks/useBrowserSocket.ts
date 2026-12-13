import { useCallback, useEffect, useRef, useState } from "react"
import { devicePrefix } from "@/lib/device"
import { createFrameSink, releaseFrame } from "@/lib/frameSink"
import { openReconnectingSocket, type ReconnectingSocket } from "@/lib/reconnectingSocket"
import { decodeFrame, type FrameHeader } from "../../shared/browser/frames"
import type {
  BrowserClientMessage,
  BrowserServerMessage,
  BrowserTab,
} from "../../shared/browser/protocol"

/**
 * The viewer half of the `/__browser` transport: one socket per selected
 * browser, JSON state in one direction, JPEG frames in the other. Connect,
 * backoff and teardown live in `openReconnectingSocket`; the frame path is what differs.
 */

type StatusMessage = Extract<BrowserServerMessage, { type: "status" }>
type PageMessage = Extract<BrowserServerMessage, { type: "page" }>

export type BrowserSocketStatus = "idle" | "connecting" | "connected" | "disconnected"

/** A decoded frame and the bitmap it paints. Whoever paints it releases it; see `releaseFrame` in `@/lib/frameSink`. */
export interface BrowserFrame {
  bitmap: ImageBitmap
  header: FrameHeader
  /**
   * The page as last reported when the frame arrived, before it was decoded,
   * and that report's generation: a frame keeps naming the page it was drawn
   * for even when the page changes while it decodes.
   */
  page: PageMessage | null
  pageGeneration: number
}

export interface UseBrowserSocket {
  status: BrowserSocketStatus
  state: StatusMessage | null
  page: PageMessage | null
  owner: "you" | "other" | "shared"
  tabs: BrowserTab[]
  followed: string | null
  frame: BrowserFrame | null
  lastFrameAt: number | null
  /** Bumped whenever the reported page's tab or URL changes. */
  pageGeneration: number
  /** Last `error` message from the transport, cleared by the next status. */
  error: string | null
  send: (message: BrowserClientMessage) => void
}

const NO_TABS: BrowserTab[] = []

function socketUrl(session: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
  // devicePrefix() routes the socket to a remote device via the hub proxy
  // ("/hub/<id>/__browser"); "" for the local device.
  const prefix = devicePrefix()
  return `${protocol}//${window.location.host}${prefix}/__browser?session=${encodeURIComponent(session)}`
}

function parseServerMessage(raw: string): BrowserServerMessage | null {
  try {
    return JSON.parse(raw) as BrowserServerMessage
  } catch {
    return null
  }
}

function sameStatus(a: StatusMessage, b: StatusMessage): boolean {
  return a.state === b.state && a.session === b.session && a.message === b.message
}

function samePage(a: PageMessage, b: PageMessage): boolean {
  return a.targetId === b.targetId && a.url === b.url && a.title === b.title
    && a.canGoBack === b.canGoBack && a.canGoForward === b.canGoForward
}

function sameTabs(a: BrowserTab[], b: BrowserTab[]): boolean {
  return a.length === b.length && a.every((tab, index) => (
    tab.targetId === b[index].targetId && tab.url === b[index].url && tab.title === b[index].title
  ))
}

/**
 * `onClipboard` carries text the page copied. It is held in a ref, so a caller
 * that re-creates it never reconnects the socket.
 */
export function useBrowserSocket(
  session: string | null,
  onClipboard?: (text: string) => void,
): UseBrowserSocket {
  const [status, setStatus] = useState<BrowserSocketStatus>("idle")
  const [state, setState] = useState<StatusMessage | null>(null)
  const [page, setPage] = useState<PageMessage | null>(null)
  const [owner, setOwner] = useState<"you" | "other" | "shared">("shared")
  const [tabs, setTabs] = useState<BrowserTab[]>(NO_TABS)
  const [followed, setFollowed] = useState<string | null>(null)
  const [frame, setFrame] = useState<BrowserFrame | null>(null)
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null)
  const [pageGeneration, setPageGeneration] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // The page each frame is attributed to, read synchronously as frames arrive.
  const pageRef = useRef<{ page: PageMessage | null; generation: number }>({ page: null, generation: 0 })

  const socketRef = useRef<ReconnectingSocket | null>(null)
  const frameRef = useRef<BrowserFrame | null>(null)
  const onClipboardRef = useRef(onClipboard)
  useEffect(() => {
    onClipboardRef.current = onClipboard
  }, [onClipboard])

  useEffect(() => {
    setState(null)
    setPage(null)
    pageRef.current = { page: null, generation: pageRef.current.generation + 1 }
    setPageGeneration(pageRef.current.generation)
    setOwner("shared")
    setTabs(NO_TABS)
    setFollowed(null)
    setError(null)
    setFrame(null)
    setLastFrameAt(null)

    if (session === null) {
      setStatus("idle")
      return
    }
    const name = session

    // Showing a frame hands its bitmap to the viewer; whatever is still out
    // when the session ends is freed here.
    const sink = createFrameSink<BrowserFrame>((next) => {
      frameRef.current = next
      setFrame(next)
      setLastFrameAt(Date.now())
    })

    function receiveFrame(buffer: ArrayBuffer): void {
      let decoded: ReturnType<typeof decodeFrame>
      try {
        decoded = decodeFrame(new Uint8Array(buffer))
      } catch {
        return
      }
      const { header } = decoded
      const { page: drawnFor, generation } = pageRef.current
      sink.push(decoded.jpeg, (bitmap) => ({ bitmap, header, page: drawnFor, pageGeneration: generation }))
    }

    function receiveText(raw: string): void {
      const message = parseServerMessage(raw)
      if (!message) return
      switch (message.type) {
        case "status":
          setState((previous) => (previous && sameStatus(previous, message) ? previous : message))
          setError(null)
          break
        case "page": {
          const previous = pageRef.current.page
          const moved = !previous || previous.targetId !== message.targetId || previous.url !== message.url
          pageRef.current = { page: previous && samePage(previous, message) ? previous : message, generation: pageRef.current.generation + (moved ? 1 : 0) }
          if (moved) setPageGeneration(pageRef.current.generation)
          setPage((current) => (current && samePage(current, message) ? current : message))
          break
        }
        case "control":
          setOwner(message.owner)
          break
        case "tabs":
          setTabs((previous) => (sameTabs(previous, message.tabs) ? previous : message.tabs))
          setFollowed(message.followed)
          break
        case "error":
          setError(message.message)
          break
        case "clipboard":
          onClipboardRef.current?.(message.text)
          break
      }
    }

    const socket = openReconnectingSocket(socketUrl(name), {
      onStatus: (next) => {
        if (next === "disconnected") setOwner("shared")
        setStatus(next)
      },
      onText: receiveText,
      onBinary: receiveFrame,
    })
    socketRef.current = socket

    return () => {
      sink.close()
      socket.close()
      socketRef.current = null
      releaseFrame(frameRef.current)
      frameRef.current = null
    }
  }, [session])

  const send = useCallback((message: BrowserClientMessage) => {
    socketRef.current?.send(JSON.stringify(message))
  }, [])

  return { status, state, page, owner, tabs, followed, frame, lastFrameAt, pageGeneration, error, send }
}
