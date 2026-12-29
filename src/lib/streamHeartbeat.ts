import { STREAM_HEARTBEAT_EVENT, STREAM_HEARTBEAT_MS } from "../../shared/contracts/streamHeartbeat"

/** A stream this long without a heartbeat is dead, though nothing said so. */
export const STREAM_SILENCE_MS = 3 * STREAM_HEARTBEAT_MS
const MAX_SILENCE_MS = 4 * STREAM_SILENCE_MS

/**
 * Notices a connection that died without an error, as one does when the
 * network changes under it: `onSilent` runs once its heartbeats stop. A stream
 * from an older server, which sends none, is never judged.
 *
 * On a very slow link a long event can hold the heartbeats behind it back, so
 * each silence in a row is given longer before the next.
 */
export class StreamHeartbeat {
  private source: EventSource | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastBeat = 0
  private beats = 0
  private patience = STREAM_SILENCE_MS

  constructor(private readonly onSilent: () => void) {}

  follow(source: EventSource): void {
    this.stop()
    this.source = source
    this.beats = 0
    source.addEventListener(STREAM_HEARTBEAT_EVENT, () => {
      if (source !== this.source) return
      this.lastBeat = Date.now()
      this.beats += 1
      if (this.beats > 1) this.patience = STREAM_SILENCE_MS
      this.timer ??= setTimeout(this.check, this.patience)
    })
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.source = null
  }

  private readonly check = (): void => {
    this.timer = undefined
    const left = this.lastBeat + this.patience - Date.now()
    if (left > 0) {
      this.timer = setTimeout(this.check, left)
      return
    }
    this.patience = Math.min(this.patience * 2, MAX_SILENCE_MS)
    this.stop()
    this.onSilent()
  }
}
