/**
 * One sign-in under way, as a Durable Object of its own, which keeps every
 * request about it in order: what Cogpit started it with, the browser it was
 * begun in, then the provider's answer and the proof that hands it over, until the
 * Cogpit that started it claims it. Claiming deletes everything, and so does
 * an alarm once its ten minutes are up. The alarm is set before anything is
 * kept, and data goes before the alarm does, so nothing is left behind by a
 * write that fails halfway.
 */

/** What Google or Slack sent the browser back with: the one-time code, or why there is none. */
export type Outcome = { code: string } | { error: string }

interface Entry {
  challenge: string
  /** What the person is asked to allow, as Cogpit asked for it. */
  scope: string
  /** A loopback address the browser goes back to with the handle; null when the person types a completion code instead. */
  returnTo: string | null
  expiresAt: number
  /** The cookie of the browser it was begun in; null until one began it. */
  browser: string | null
  outcome: Outcome | null
  /** What the claim must present with the verifier for a code: the handle, or the completion code. Null until the provider answered with one. */
  proof: string | null
  /** Claims that presented the wrong proof. */
  wrong: number
}

/** The parts of a Durable Object's storage used here, so the Worker builds without Cloudflare's type package. */
export interface SignInStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  deleteAll(): Promise<void>
  setAlarm(scheduledTime: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface SignInState {
  storage: SignInStorage
}

/** How long a sign-in may take, from the moment Cogpit starts it. */
export const SIGN_IN_MS = 10 * 60_000
/** Wrong proofs a sign-in survives: the next ends it. */
export const MAX_WRONG = 5

const KEY = "sign-in"

function answer(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export class SignIn {
  constructor(private readonly state: SignInState) {}

  async fetch(request: Request): Promise<Response> {
    const body = await request.json() as Record<string, string>
    switch (new URL(request.url).pathname) {
      case "/start": return this.start(body.challenge, body.scope, body.returnTo || null)
      case "/begin": return this.begin(body.browser, body.candidate)
      case "/answer": return this.answer(body)
      case "/take": return this.take(body.challenge, body.proof)
      default: return answer(404)
    }
  }

  /** Its time is up: nothing of it stays. */
  async alarm(): Promise<void> {
    await this.state.storage.deleteAll()
  }

  /** The entry while it is good; one whose alarm is late is deleted here. */
  private async entry(): Promise<Entry | null> {
    const entry = await this.state.storage.get<Entry>(KEY)
    if (!entry) return null
    if (entry.expiresAt > Date.now()) return entry
    await this.forget()
    return null
  }

  private async forget(): Promise<void> {
    await this.state.storage.deleteAll()
    await this.state.storage.deleteAlarm()
  }

  private async start(challenge: string, scope: string, returnTo: string | null): Promise<Response> {
    if (await this.state.storage.get(KEY)) return answer(409)
    const expiresAt = Date.now() + SIGN_IN_MS
    await this.state.storage.setAlarm(expiresAt)
    await this.state.storage.put(KEY, { challenge, scope, returnTo, expiresAt, browser: null, outcome: null, proof: null, wrong: 0 } satisfies Entry)
    return answer(201)
  }

  /**
   * The first browser to open it gets it, and opens it again as often as it
   * likes. Any other does not: a sign-in page forwarded elsewhere is of no use.
   */
  private async begin(browser: string, candidate: string): Promise<Response> {
    const entry = await this.entry()
    if (!entry) return answer(410)
    if (entry.outcome) return answer(409)
    if (entry.browser === null) {
      await this.state.storage.put(KEY, { ...entry, browser: candidate } satisfies Entry)
      return answer(200, { challenge: entry.challenge, scope: entry.scope, browser: candidate })
    }
    if (entry.browser !== browser) return answer(403)
    return answer(200, { challenge: entry.challenge, scope: entry.scope, browser })
  }

  /**
   * The first answer, from the browser that began it, counts: a later one, such
   * as a reloaded tab's, changes nothing. A code is kept with the proof that
   * takes it, `handle` for a sign-in that goes back to its own computer,
   * `completion` for one whose person types it in.
   */
  private async answer({ browser, handle, completion, ...given }: Record<string, string>): Promise<Response> {
    const entry = await this.entry()
    if (!entry) return answer(410)
    if (entry.browser === null || entry.browser !== browser) return answer(403)
    if (entry.outcome) return answer(409)
    const outcome: Outcome = "code" in given ? { code: given.code } : { error: given.error }
    const proof = "code" in outcome ? (entry.returnTo === null ? completion : handle) : null
    await this.state.storage.put(KEY, { ...entry, outcome, proof } satisfies Entry)
    return answer(200, { returnTo: entry.returnTo })
  }

  /**
   * The provider's answer, once, for whoever holds the verifier of the challenge the
   * sign-in started with and, for a code, the proof that it reached the right
   * Cogpit. A refusal needs no proof: it hands nothing over.
   */
  private async take(challenge: string, proof: string): Promise<Response> {
    const entry = await this.entry()
    if (!entry) return answer(410)
    // Someone without the verifier learns nothing, and takes nothing from the person signing in.
    if (entry.challenge !== challenge) return answer(403)
    if (!entry.outcome) return answer(202, { answered: false })
    if ("code" in entry.outcome) {
      if (proof === "") return answer(202, { answered: true })
      if (proof !== entry.proof) {
        const wrong = entry.wrong + 1
        if (wrong >= MAX_WRONG) await this.forget()
        else await this.state.storage.put(KEY, { ...entry, wrong } satisfies Entry)
        return answer(401, { left: MAX_WRONG - wrong })
      }
    }
    await this.forget()
    return answer(200, { outcome: entry.outcome, scope: entry.scope })
  }
}
