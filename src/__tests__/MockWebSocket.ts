/** A WebSocket stand-in that records its URL and sends and fires nothing on its own. */
export class MockWebSocket {
  static OPEN = 1
  static CLOSED = 3
  static instances: MockWebSocket[] = []

  binaryType = "blob"
  readyState = 0
  sent: string[] = []
  onopen: null | (() => void) = null
  onmessage: null | ((event: MessageEvent) => void) = null
  onclose: null | (() => void) = null

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = MockWebSocket.CLOSED
  }
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
  emit(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }
  drop() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }

  static latest(): MockWebSocket {
    return MockWebSocket.instances[MockWebSocket.instances.length - 1]
  }
}
