import { randomUUID } from "node:crypto"
import type { CommandReceipt, CommandState } from "../../shared/contracts/orchestration"
import { batchedCommand, batchFollowers } from "./commandBatch"
import { DeliveryRefused } from "./deliveryGuards"
import { OrchestrationStore, type DispatcherLease, type StoredCommand } from "./store"

const SETTLED = { isError: false, message: undefined }

export interface DispatchDelivery {
  delivery: "started" | "enqueued" | "steered" | "busy"
  turnId?: string
  completion?: Promise<{ isError: boolean; message?: string }>
}
/** A refusal that names how the command settles and why, instead of the generic hold. */
export interface DispatchRefusal { disposition: "held" | "cancelled"; reason: string; code?: string }

export interface DispatchAuthority {
  authorize(command: StoredCommand): Promise<boolean | DispatchRefusal>
  deliver(command: StoredCommand, currentAttempt: () => boolean): Promise<DispatchDelivery>
  activity(command: StoredCommand): { live: boolean; running: boolean }
  /** Told of a command that failed before the agent took it, which no transcript records. */
  undelivered?(command: StoredCommand, reason: string): void
}

export class CommandDispatcher {
  private readonly owner = randomUUID()
  private lease: DispatcherLease | null = null
  private timer?: ReturnType<typeof setInterval>
  private readonly authorities = new Map<string, DispatchAuthority>()
  private readonly active = new Map<string, StoredCommand>()
  private ticking = false
  private closed = false
  private readonly waiters = new Set<() => void>()
  private readonly tickHooks = new Set<(lease: DispatcherLease) => Promise<void>>()
  private readonly lifetime = new AbortController()
  /** Aborted when the dispatcher closes: work it started stops before any further I/O. */
  get signal(): AbortSignal { return this.lifetime.signal }

  constructor(readonly store: OrchestrationStore) {}
  start(): boolean {
    if (this.closed) return false
    this.lease = this.store.acquire(this.owner)
    if (!this.timer) { this.timer = setInterval(() => { void this.tick() }, 500); this.timer.unref() }
    return this.lease !== null
  }
  attach(scope: string, conversationId: string, authority: DispatchAuthority): void { this.authorities.set(JSON.stringify([scope, conversationId]), authority) }
  detach(scope: string, conversationId: string): void { this.authorities.delete(JSON.stringify([scope, conversationId])) }
  hasAuthority(scope: string, conversationId: string): boolean { return this.authorities.has(JSON.stringify([scope, conversationId])) }
  /** Runs `hook` on every tick this dispatcher holds the lease, before queued commands are claimed: the one scheduler clock. */
  onTick(hook: (lease: DispatcherLease) => Promise<void>): () => void { this.tickHooks.add(hook); return () => this.tickHooks.delete(hook) }
  async tick(): Promise<void> {
    if (this.ticking || this.closed) return
    this.ticking = true
    try {
      this.lease = this.store.acquire(this.owner)
      const lease = this.lease
      if (!lease) { this.active.clear(); return }
      for (const hook of this.tickHooks) {
        try { await hook(lease) } catch (error) { if (!this.closed) console.error("[orchestration] scheduled work failed", error) }
      }
      for (const [key, command] of this.active) {
        const authority = this.authorities.get(JSON.stringify([command.scope, command.receipt.conversationId]))
        if (!authority) continue
        const activity = authority.activity(command)
        if (!activity.live || !activity.running) {
          this.store.finish(command, lease, "completed")
          this.active.delete(key)
        }
      }
      for (const candidate of this.store.queued()) {
        const authority = this.authorities.get(JSON.stringify([candidate.scope, candidate.receipt.conversationId]))
        if (!authority) continue
        const verdict = await authority.authorize(candidate).catch(() => false)
        if (verdict !== true) {
          const claimed = this.store.claim(candidate.scope, candidate.receipt.id, lease)
          if (claimed) this.store.finish(claimed, lease, verdict ? verdict.disposition : "held", verdict ? { error: verdict.reason, errorCode: verdict.code } : { error: "Sign in with access to this session, then resume its queue." })
          continue
        }
        const activity = authority.activity(candidate)
        if (activity.running && candidate.receipt.intent === "queue") continue
        const batch = this.store.claimBatch(candidate.scope, candidate.receipt.id, lease, batchFollowers)
        if (!batch.length) continue
        // Provider I/O can take seconds; the heartbeat continues independently.
        void this.dispatch(batch, lease, authority)
      }
    } catch (error) { if (!this.closed) console.error("[orchestration] dispatcher tick failed", error) } finally { this.ticking = false }
  }
  /** Delivers messages claimed together as one, so they share its turn and settle with it. */
  private async dispatch(batch: readonly StoredCommand[], lease: DispatcherLease, authority: DispatchAuthority): Promise<void> {
    const command = batchedCommand(batch)
    const settle = (state: CommandState, details?: Partial<CommandReceipt>) => batch.map((member) => this.store.finish(member, lease, state, details)).some(Boolean)
    let taken = false
    try {
      const verdict = await authority.authorize(command).catch(() => false)
      if (verdict !== true) { settle(verdict ? verdict.disposition : "held", verdict ? { error: verdict.reason, errorCode: verdict.code } : { error: "Access changed before delivery" }); return }
      const currentAttempt = () => !this.closed && this.store.currentAttempt(command, lease)
      if (!currentAttempt()) return
      if (command.payload.onlyWhileRunning && !authority.activity(command).running) {
        settle("cancelled", { error: "Informational notification skipped because the agent is idle." })
        return
      }
      const outcome = await authority.deliver(command, currentAttempt)
      if (this.closed) return
      if (outcome.delivery === "busy") {
        if (command.payload.onlyWhileRunning) {
          settle("cancelled", { error: "Informational notification could not join the active turn." })
          return
        }
        settle("held", { error: "Agent is busy; review and resume the queue." })
        return
      }
      if (!settle("delivered", { delivery: outcome.delivery, turnId: outcome.turnId })) return
      taken = true
      if (outcome.completion) {
        // A message that joined a running turn, or only informs, is done once the agent accepts it: the turn's outcome is not its own.
        const settled = outcome.delivery !== "started" || command.payload.notification === true
        const result = await (settled ? outcome.completion.then(() => SETTLED, () => SETTLED) : outcome.completion)
        if (!this.closed) settle(result.isError ? "failed" : "completed", { error: result.isError ? result.message ?? "Turn failed" : undefined })
      } else for (const member of batch) this.active.set(JSON.stringify([member.scope, member.receipt.id]), member)
    } catch (error) {
      if (this.closed) return
      if (error instanceof DeliveryRefused) {
        settle(error.disposition, { error: error.message, errorCode: error.code })
        void this.tick()
        return
      }
      const reason = error instanceof Error ? error.message : "Agent delivery failed"
      if (settle("failed", { error: reason }) && !taken) authority.undelivered?.(command, reason)
    }
    void this.tick()
  }
  async wait(scope: string, id: string, timeoutMs = 90000): Promise<CommandReceipt | null> {
    const settled = new Set(["completed", "failed", "cancelled", "held"])
    const current = this.store.command(scope, id)?.receipt
    if (!current || settled.has(current.state)) return current ?? null
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); stop(); this.waiters.delete(finish); resolve(this.store.command(scope, id)?.receipt ?? null) }
      const stop = this.store.subscribe((event) => {
        if (event.type !== "command") return
        const receipt = this.store.command(scope, id)?.receipt
        if (receipt && settled.has(receipt.state)) finish()
      })
      const timer = setTimeout(finish, timeoutMs)
      this.waiters.add(finish)
    })
  }
  close(): void {
    for (const finish of this.waiters) finish()
    this.closed = true
    this.lifetime.abort(new Error("The command dispatcher closed"))
    if (this.timer) clearInterval(this.timer)
    if (this.lease) this.store.release(this.lease)
    this.authorities.clear(); this.active.clear(); this.tickHooks.clear()
  }
}
