// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { GOOGLE_API } from "../../../../shared/googleScopes"
import { createRelay, EXCHANGE_MS, GOOGLE_AUTHORIZATION_URL, GOOGLE_TOKEN_URL, MAX_BODY_BYTES, SLACK_AUTHORIZATION_URL, SLACK_TOKEN_URL, type Env, type Limits, type RateLimiter } from "../relay"
import { MAX_WRONG, SIGN_IN_MS } from "../signIn"
import { memorySignIns, type MemorySignIns } from "./memory"

const ORIGIN = "https://auth.cogpit.dev"
const ID = "a".repeat(43)
const VERIFIER = "v".repeat(43)
const GMAIL = `${GOOGLE_API}gmail.modify`
const SCOPE = `${GMAIL} openid email`
const TOKENS = { access_token: "ya29.access", expires_in: 3599, refresh_token: "1//refresh", scope: `${GMAIL} openid ${GOOGLE_API}userinfo.email`, token_type: "Bearer", id_token: "header.claims.signature" }
let CHALLENGE = ""

let signIns: MemorySignIns
let env: Env
let google: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>
let relay: ReturnType<typeof createRelay>

beforeAll(async () => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))
  CHALLENGE = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
})

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-04T12:00:00Z"), toFake: ["Date"] })
  signIns = memorySignIns()
  env = { GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "the-secret", SIGN_INS: signIns }
  google = vi.fn(async () => Response.json({ ...TOKENS, something_else: "kept at Google" }))
  relay = createRelay(google)
})

afterEach(() => vi.useRealTimers())

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return relay(new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), env)
}

function get(path: string, cookie = ""): Promise<Response> {
  return relay(new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }), env)
}

const RETURN_TO = "http://127.0.0.1:19384/api/connections/service-return"
const start = (id = ID, scope = SCOPE, returnTo = "") => post("/google/start", { id, challenge: CHALLENGE, scope, returnTo })
const claim = (id = ID, proof = "", codeVerifier = VERIFIER) => post("/google/claim", { id, codeVerifier, proof })

/** The completion code a page shows, as Cogpit sends it on. */
async function shownCode(page: Response): Promise<string> {
  const match = /<p class="code">([A-Z2-9]{3})-([A-Z2-9]{3})<\/p>/.exec(await page.text())
  expect(match).not.toBeNull()
  return match![1]! + match![2]!
}

/** A sign-in begun in `browser` and answered by Google with a code: the page it ends on. */
async function signedIn(browser: Browser, id = ID, code = "4/0code"): Promise<Response> {
  await begin(browser, id)
  return back(browser, { state: id, code })
}

/** A browser: the cookies the service set in it, for the sign-in it began. */
interface Browser {
  cookie: string
}

/** The browser opens the sign-in from Cogpit; where the service sends it, and the cookie it keeps. */
async function begin(browser: Browser, id = ID): Promise<Response> {
  const response = await get(`/google/begin?id=${id}`, browser.cookie)
  const set = response.headers.get("set-cookie")
  if (set) browser.cookie = set.split(";")[0]!
  return response
}

/** The browser, sent back by Google. */
function back(browser: Browser, query: Record<string, string>): Promise<Response> {
  return get(`/google/callback?${new URLSearchParams(query)}`, browser.cookie)
}

/** The form Google's token endpoint was sent, call by call. */
function sentToGoogle(url = GOOGLE_TOKEN_URL): Record<string, string>[] {
  return google.mock.calls.filter(([to]) => to === url).map(([, init]) => Object.fromEntries(new URLSearchParams(String(init.body))))
}

describe("Cogpit's sign-in service", () => {
  it("names the public client ID, and lets it be kept a while", async () => {
    const response = await get("/google/config")
    expect(await response.json()).toEqual({ clientId: "client.apps.googleusercontent.com" })
    expect(response.headers.get("cache-control")).toBe("public, max-age=300")
  })

  it("asks Google for what Cogpit started, keeps the code until the Cogpit holding the verifier claims it, swaps it once, and forgets the sign-in", async () => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level))
    expect((await start()).status).toBe(204)
    expect(await (await claim()).json()).toEqual({ status: "pending" })

    const browser: Browser = { cookie: "" }
    const begun = await begin(browser)
    expect(begun.status).toBe(302)
    const asked = new URL(begun.headers.get("location")!)
    expect(asked.origin + asked.pathname).toBe(GOOGLE_AUTHORIZATION_URL)
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      response_type: "code",
      client_id: "client.apps.googleusercontent.com",
      redirect_uri: `${ORIGIN}/google/callback`,
      state: ID,
      scope: SCOPE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
    })
    expect(begun.headers.get("set-cookie")).toMatch(new RegExp(`^__Host-sign-in-${ID}=[\\w-]{43}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`))

    const page = await back(browser, { state: ID, code: "4/0code", iss: "https://accounts.google.com", scope: TOKENS.scope })
    expect(page.status).toBe(200)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("referrer-policy")).toBe("no-referrer")
    expect(page.headers.get("set-cookie")).toContain("Max-Age=0")
    const code = await shownCode(page.clone())
    expect(await page.text()).toContain("Enter this code in Cogpit, where you chose Connect.")

    // Anyone who saw the address has the id, never the verifier.
    expect(await (await claim(ID, code, "w".repeat(43))).json()).toEqual({ status: "gone" })
    expect(signIns.stored(`google:${ID}`)).toMatchObject({ outcome: { code: "4/0code" }, proof: code })
    // The Cogpit that started it learns Google answered, and gets the tokens only with the code its person typed.
    expect(await (await claim()).json()).toEqual({ status: "answered" })
    expect(google).not.toHaveBeenCalled()

    const claimed = await claim(ID, code)
    expect(claimed.status).toBe(200)
    expect(await claimed.json()).toEqual(TOKENS)
    expect(sentToGoogle()).toEqual([{
      grant_type: "authorization_code",
      code: "4/0code",
      code_verifier: VERIFIER,
      redirect_uri: `${ORIGIN}/google/callback`,
      client_id: "client.apps.googleusercontent.com",
      client_secret: "the-secret",
    }])
    expect(signIns.stored(`google:${ID}`)).toBeNull()
    expect(signIns.alarmed(`google:${ID}`)).toBe(false)
    expect(await (await claim(ID, code)).json()).toEqual({ status: "gone" })
    expect(google).toHaveBeenCalledTimes(1)
    for (const spy of logged) expect(spy).not.toHaveBeenCalled()
  })

  it("sends a browser on the starting Cogpit's own computer back to it with a handle, which the claim must bring", async () => {
    await start(ID, SCOPE, RETURN_TO)
    const page = await signedIn({ cookie: "" })
    expect(page.status).toBe(302)
    expect(page.headers.get("referrer-policy")).toBe("no-referrer")
    const back = new URL(page.headers.get("location")!)
    expect(back.origin + back.pathname).toBe(RETURN_TO)
    expect(back.searchParams.get("id")).toBe(ID)
    const handle = back.searchParams.get("handle")!
    expect(handle).toMatch(/^[\w-]{43}$/)

    expect(await (await claim()).json()).toEqual({ status: "answered" })
    expect((await claim(ID, handle)).status).toBe(200)
    expect(sentToGoogle()).toHaveLength(1)
  })

  it("takes a browser back to no address but a Cogpit's on loopback", async () => {
    for (const returnTo of [
      "https://attacker.example/api/connections/service-return",
      "http://192.168.1.5:19384/api/connections/service-return",
      "http://127.0.0.1:19384/elsewhere",
      "http://127.0.0.1.attacker.example:19384/api/connections/service-return",
    ]) expect([returnTo, (await start(ID, SCOPE, returnTo)).status]).toEqual([returnTo, 400])
    expect(signIns.stored(`google:${ID}`)).toBeNull()
  })

  it("hands nothing to a Cogpit whose sign-in link was opened by someone else, who never gave it their code", async () => {
    // Someone's Cogpit started it, and sent the unopened link to a stranger, who signs in.
    await start()
    const stranger: Browser = { cookie: "" }
    await signedIn(stranger)
    for (let left = MAX_WRONG - 1; left > 0; left -= 1) {
      expect(await (await claim(ID, "AAAAAA")).json()).toEqual({ status: "wrong", left })
    }
    expect(await (await claim(ID, "AAAAAA")).json()).toEqual({ status: "wrong", left: 0 })
    expect(signIns.stored(`google:${ID}`)).toBeNull()
    expect(await (await claim(ID, "AAAAAA")).json()).toEqual({ status: "gone" })

    // Sent back to its own computer, the stranger's browser takes the handle to a Cogpit of their own, if any.
    const other = "j".repeat(43)
    await start(other, SCOPE, RETURN_TO)
    await signedIn({ cookie: "" }, other)
    expect(await (await claim(other)).json()).toEqual({ status: "answered" })
    expect((await claim(other, "x".repeat(43))).status).toBe(403)
    expect(google).not.toHaveBeenCalled()
  })

  it("lets only the browser that began a sign-in finish it, so a page forwarded elsewhere is of no use", async () => {
    await start()
    const mine: Browser = { cookie: "" }
    const google = new URL((await begin(mine)).headers.get("location")!)

    const elsewhere: Browser = { cookie: "" }
    const opened = await begin(elsewhere)
    expect([opened.status, await opened.text()]).toEqual([403, expect.stringContaining("belongs to another browser")])
    const forwarded = await back(elsewhere, { state: google.searchParams.get("state")!, code: "4/theirs" })
    expect([forwarded.status, await forwarded.text()]).toEqual([403, expect.stringContaining("belongs to another browser")])
    expect(await back({ cookie: `__Host-sign-in-${ID}=guessed` }, { state: ID, code: "4/guess" }).then(({ status }) => status)).toBe(403)
    expect(signIns.stored(`google:${ID}`)).toMatchObject({ outcome: null })

    // The browser that began it opens it again as often as it likes.
    expect((await begin(mine)).status).toBe(302)
    expect((await back(mine, { state: ID, code: "4/mine" })).status).toBe(200)
    expect(signIns.stored(`google:${ID}`)).toMatchObject({ outcome: { code: "4/mine" } })

    // A sign-in nobody began cannot be answered at all.
    const unbegun = "e".repeat(43)
    await start(unbegun)
    expect((await back({ cookie: "" }, { state: unbegun, code: "4/x" })).status).toBe(403)
  })

  it("asks Google for nothing Cogpit does not use, and hands over nothing the sign-in did not ask for", async () => {
    const ADMIN = "https://www.googleapis.com/auth/admin.directory.user"
    const MAIL = "https://mail.google.com/"
    expect(await (await start(ID, `${GMAIL} ${ADMIN}`)).json()).toEqual({ error: "invalid_scope" })
    expect(signIns.stored(`google:${ID}`)).toBeNull()
    expect((await start(ID, "")).status).toBe(400)

    // Google says it granted more than was asked for: the page does not count.
    await start()
    const browser: Browser = { cookie: "" }
    await begin(browser)
    expect(await (await back(browser, { state: ID, code: "4/more", scope: `${GMAIL} ${MAIL}` })).text()).toContain("Google did not sign you in")
    expect(await (await claim()).json()).toEqual({ status: "error", error: "invalid_scope" })

    // Search Console was asked for; Google's answer grants Gmail too, which Cogpit uses elsewhere: dropped, and revoked nowhere.
    const SEARCH = `${GOOGLE_API}webmasters.readonly`
    const other = "f".repeat(43)
    await start(other, `${SEARCH} openid email`)
    const code = await shownCode(await signedIn({ cookie: "" }, other))
    google.mockResolvedValueOnce(Response.json({ ...TOKENS, scope: `${SEARCH} ${GMAIL} openid ${GOOGLE_API}userinfo.email` }))
    const refused = await claim(other, code)
    expect([refused.status, await refused.json()]).toEqual([400, { error: "invalid_scope" }])
    expect(google.mock.calls.map(([url]) => url)).toEqual([GOOGLE_TOKEN_URL])

    // What it asked for comes back under Google's long names for `email` and `profile`, which count as asked.
    const third = "k".repeat(43)
    await start(third, `${SEARCH} openid email profile`)
    const thirdCode = await shownCode(await signedIn({ cookie: "" }, third))
    google.mockResolvedValueOnce(Response.json({ ...TOKENS, scope: `${SEARCH} openid ${GOOGLE_API}userinfo.email ${GOOGLE_API}userinfo.profile` }))
    expect((await claim(third, thirdCode)).status).toBe(200)

    google.mockResolvedValueOnce(Response.json({ ...TOKENS, scope: ADMIN }))
    expect(await (await post("/google/token", { refresh_token: "1//refresh" })).json()).toEqual({ error: "invalid_scope" })
    expect(google.mock.calls.every(([url]) => url === GOOGLE_TOKEN_URL)).toBe(true)
  })

  it("says the sign-in is over when the code was spent but Google could not swap it", async () => {
    const brokenOff = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"access_token":"ya29.'))
        controller.error(new Error("connection reset"))
      },
    }), { status: 200, headers: { "content-type": "application/json" } })
    const failures: (() => Promise<Response>)[] = [
      async () => { throw new Error("offline") },
      async () => new Response("down", { status: 503 }),
      async () => Response.json({ error: "rate_limit_exceeded" }, { status: 429 }),
      async () => brokenOff(),
    ]
    for (const [index, failure] of failures.entries()) {
      const id = String(index).repeat(43)
      await start(id)
      const code = await shownCode(await signedIn({ cookie: "" }, id))
      google.mockImplementationOnce(failure)
      const answer = await claim(id, code)
      expect([answer.status, await answer.json()]).toEqual([200, { status: "failed" }])
      expect(signIns.stored(`google:${id}`)).toBeNull()
    }
  })

  it("passes on Google's refusal of the code, and its sign-in page's", async () => {
    google.mockResolvedValueOnce(Response.json({ error: "invalid_grant", error_description: "Bad Request" }, { status: 400 }))
    await start()
    const browser: Browser = { cookie: "" }
    const code = await shownCode(await signedIn(browser))
    const refused = await claim(ID, code)
    expect([refused.status, await refused.json()]).toEqual([400, { error: "invalid_grant" }])

    const other = "b".repeat(43)
    await start(other)
    await begin(browser, other)
    const page = await back(browser, { state: other, error: "access_denied" })
    expect(await page.text()).toContain("Sign-in cancelled")
    expect(await (await claim(other)).json()).toEqual({ status: "error", error: "access_denied" })
    expect(signIns.stored(`google:${other}`)).toBeNull()
    expect(google).toHaveBeenCalledTimes(1)
  })

  it("keeps the first answer, and none for a sign-in it was not told of or that is over", async () => {
    await start()
    const browser: Browser = { cookie: "" }
    await begin(browser)
    await back(browser, { state: ID, code: "4/first" })
    browser.cookie = `__Host-sign-in-${ID}=${(signIns.stored(`google:${ID}`) as { browser: string }).browser}`
    const again = await back(browser, { state: ID, code: "4/second" })
    expect([again.status, await again.text()]).toEqual([409, expect.stringContaining("already came back")])
    expect(signIns.stored(`google:${ID}`)).toMatchObject({ outcome: { code: "4/first" } })
    expect((await begin(browser)).status).toBe(409)

    const unknown = "c".repeat(43)
    expect((await back(browser, { state: unknown, code: "4/x" })).status).toBe(410)
    expect((await get(`/google/begin?id=${unknown}`)).status).toBe(410)
    expect(signIns.stored(`google:${unknown}`)).toBeNull()
    expect(await (await claim(unknown)).json()).toEqual({ status: "gone" })
    const malformed: Record<string, string>[] = [
      { state: "short", code: "4/x" }, { state: ID }, { state: ID, code: "4/x", iss: "https://evil.example" }, { state: ID, error: "Not A Code" },
    ]
    for (const query of malformed) expect((await back(browser, query)).status).toBe(400)
    expect((await get("/google/begin?id=short")).status).toBe(400)
    expect((await start()).status).toBe(409)
  })

  it("keeps nothing past ten minutes", async () => {
    await start()
    expect(signIns.alarmed(`google:${ID}`)).toBe(true)
    const browser: Browser = { cookie: "" }
    await begin(browser)
    vi.setSystemTime(Date.now() + SIGN_IN_MS)
    expect((await back(browser, { state: ID, code: "4/late" })).status).toBe(410)
    expect(await (await claim()).json()).toEqual({ status: "gone" })

    const other = "d".repeat(43)
    await start(other)
    await begin(browser, other)
    await back(browser, { state: other, code: "4/unclaimed" })
    vi.setSystemTime(Date.now() + SIGN_IN_MS)
    await signIns.ringAlarms()
    expect(signIns.stored(`google:${other}`)).toBeNull()
  })

  it("gives Google a bounded time for its whole answer, so Cogpit hears the sign-in is over before it gives up", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] })
    await start()
    const code = await shownCode(await signedIn({ cookie: "" }))
    let asked = () => {}
    const reached = new Promise<void>((resolve) => {
      asked = resolve
    })
    google.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      asked()
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
    }))
    const claiming = claim(ID, code)
    await reached
    await vi.advanceTimersByTimeAsync(EXCHANGE_MS)
    const answer = await claiming
    expect([answer.status, await answer.json()]).toEqual([200, { status: "failed" }])
    expect(EXCHANGE_MS).toBeLessThan(15_000)
  })

  it("leaves nothing without its alarm when a write fails halfway", async () => {
    signIns.failNext("setAlarm")
    await expect(start()).rejects.toThrow("setAlarm failed")
    expect(signIns.stored(`google:${ID}`)).toBeNull()

    signIns.failNext("put")
    await expect(start()).rejects.toThrow("put failed")
    expect([signIns.stored(`google:${ID}`), signIns.alarmed(`google:${ID}`)]).toEqual([null, true])

    const other = "g".repeat(43)
    await start(other)
    const code = await shownCode(await signedIn({ cookie: "" }, other))
    signIns.failNext("deleteAlarm")
    await expect(claim(other, code)).rejects.toThrow("deleteAlarm failed")
    // The code went first; an alarm left over only deletes what is already gone.
    expect(signIns.stored(`google:${other}`)).toBeNull()
    expect(google).not.toHaveBeenCalled()
  })

  it("renews a sign-in with the app's secret, and says when Google cannot be reached", async () => {
    const renewed = await post("/google/token", { refresh_token: "1//refresh" })
    expect([renewed.status, await renewed.json()]).toEqual([200, TOKENS])
    expect(sentToGoogle()).toEqual([{ grant_type: "refresh_token", refresh_token: "1//refresh", client_id: "client.apps.googleusercontent.com", client_secret: "the-secret" }])

    google.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }))
    expect(await (await post("/google/token", { refresh_token: "1//gone" })).json()).toEqual({ error: "invalid_grant" })
    google.mockResolvedValueOnce(new Response("down", { status: 503 }))
    expect((await post("/google/token", { refresh_token: "1//refresh" })).status).toBe(502)
    google.mockRejectedValueOnce(new Error("offline"))
    const unreachable = await post("/google/token", { refresh_token: "1//refresh" })
    expect([unreachable.status, await unreachable.json()]).toEqual([502, { error: "temporarily_unavailable" }])
  })

  it("still signs in and renews what Cogpit 3.13 and older asked for, read-only scopes included", async () => {
    const older = ["gmail.readonly", "gmail.compose", "gmail.modify", "calendar.events.readonly", "calendar.events", "documents.readonly", "tasks.readonly"].map((scope) => GOOGLE_API + scope).join(" ")
    expect((await start(ID, `${older} openid email`)).status).toBe(204)
    google.mockResolvedValueOnce(Response.json({ ...TOKENS, scope: older }))
    const renewed = await post("/google/token", { refresh_token: "1//refresh" })
    expect([renewed.status, (await renewed.json() as { scope: string }).scope]).toEqual([200, older])
  })

  it("answers servers only, with exactly the fields it needs", async () => {
    expect((await post("/google/token", { refresh_token: "1//r" }, { origin: "https://evil.example" })).status).toBe(403)
    expect((await post("/google/token", { refresh_token: "1//r" }, { "content-type": "text/plain" })).status).toBe(415)
    expect((await post("/google/token", { refresh_token: "1//r", extra: "x" })).status).toBe(400)
    expect((await post("/google/token", { refresh_token: "has space" })).status).toBe(400)
    expect((await post("/google/token", "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(400)
    expect((await post("/google/token", { refresh_token: "x".repeat(MAX_BODY_BYTES) })).status).toBe(400)
    expect((await post("/google/start", { id: ID, challenge: "short", scope: SCOPE, returnTo: "" })).status).toBe(400)
    expect((await post("/google/start", { id: ID, challenge: CHALLENGE, scope: SCOPE })).status).toBe(400)
    expect((await post("/google/claim", { id: ID, codeVerifier: "short", proof: "" })).status).toBe(400)
    expect((await post("/google/claim", { id: ID, codeVerifier: VERIFIER, proof: "has space" })).status).toBe(400)
    expect((await get("/google/claim")).status).toBe(405)
    expect((await relay(new Request(`${ORIGIN}/google/claim`, { method: "OPTIONS" }), env)).headers.has("access-control-allow-origin")).toBe(false)
    expect((await get("/")).status).toBe(404)
    expect(google).not.toHaveBeenCalled()
  })

  it("answers 503 until its secret is set", async () => {
    env = { ...env, GOOGLE_CLIENT_SECRET: undefined }
    expect((await get("/google/config")).status).toBe(503)
    expect((await post("/google/token", { refresh_token: "1//r" })).status).toBe(503)
  })

  it("counts starts, claims, renewals and browsers apart, and caps new sign-ins at each location", async () => {
    const counted: [keyof Limits, string][] = []
    const full = new Set<keyof Limits>()
    const limiter = (name: keyof Limits): RateLimiter => ({
      limit: async ({ key }) => {
        counted.push([name, key])
        return { success: !full.has(name) }
      },
    })
    env = { ...env, START_LIMIT: limiter("START_LIMIT"), NEW_SIGN_INS: limiter("NEW_SIGN_INS"), CLAIM_LIMIT: limiter("CLAIM_LIMIT"), TOKEN_LIMIT: limiter("TOKEN_LIMIT"), BROWSER_LIMIT: limiter("BROWSER_LIMIT") }
    const from = { "cf-connecting-ip": "203.0.113.7" }
    await post("/google/start", { id: ID, challenge: CHALLENGE, scope: SCOPE, returnTo: "" }, from)
    await post("/google/claim", { id: ID, codeVerifier: VERIFIER, proof: "" }, from)
    await post("/google/token", { refresh_token: "1//r" }, from)
    await relay(new Request(`${ORIGIN}/google/begin?id=${ID}`, { headers: from }), env)
    expect(counted).toEqual([
      ["START_LIMIT", "203.0.113.7"], ["NEW_SIGN_INS", "all"], ["CLAIM_LIMIT", "203.0.113.7"], ["TOKEN_LIMIT", "203.0.113.7"], ["BROWSER_LIMIT", "203.0.113.7"],
    ])

    // Polling that uses up its budget leaves a renewal's alone.
    full.add("CLAIM_LIMIT")
    const busy = await post("/google/claim", { id: ID, codeVerifier: VERIFIER, proof: "" }, from)
    expect([busy.status, busy.headers.get("retry-after"), await busy.json()]).toEqual([429, "60", { error: "slow_down" }])
    expect((await post("/google/token", { refresh_token: "1//r" }, from)).status).toBe(200)

    full.add("NEW_SIGN_INS")
    expect((await post("/google/start", { id: "h".repeat(43), challenge: CHALLENGE, scope: SCOPE, returnTo: "" }, from)).status).toBe(429)
    expect(signIns.stored("h".repeat(43))).toBeNull()
    full.add("BROWSER_LIMIT")
    const page = await back({ cookie: "" }, { state: ID, code: "4/x" })
    expect([page.status, page.headers.get("retry-after"), await page.text()]).toEqual([429, "60", expect.stringContaining("Too many sign-ins")])
  })
})

describe("Slack through the sign-in service", () => {
  const SLACK_SCOPE = "search:read.public im:history users:read"
  const SLACK_ANSWER = {
    ok: true,
    app_id: "A0COGPIT",
    authed_user: { id: "U1", scope: "search:read.public,im:history,users:read", access_token: "xoxp-1-person", token_type: "user", extra: "kept at Slack" },
    team: { id: "T1", name: "Honest Digital", domain: "kept at Slack" },
    enterprise: null,
  }

  beforeEach(() => {
    env = { ...env, SLACK_CLIENT_ID: "123.456", SLACK_CLIENT_SECRET: "slack-secret" }
    google.mockImplementation(async (url) => (url === SLACK_TOKEN_URL ? Response.json(SLACK_ANSWER) : Response.json(TOKENS)))
  })

  const startSlack = (id = ID, scope = SLACK_SCOPE) => post("/slack/start", { id, challenge: CHALLENGE, scope, returnTo: "" })
  const claimSlack = (proof: string, id = ID) => post("/slack/claim", { id, codeVerifier: VERIFIER, proof })

  async function signedInToSlack(browser: Browser, query: Record<string, string> = { state: ID, code: "slack-code" }): Promise<Response> {
    const begun = await get(`/slack/begin?id=${ID}`, browser.cookie)
    browser.cookie = begun.headers.get("set-cookie")!.split(";")[0]!
    return get(`/slack/callback?${new URLSearchParams(query)}`, browser.cookie)
  }

  it("asks Slack with Cogpit's app for what Cogpit started, and hands over the person's token and team alone", async () => {
    expect(await (await get("/slack/config")).json()).toEqual({ clientId: "123.456" })
    expect((await startSlack()).status).toBe(204)

    const browser: Browser = { cookie: "" }
    const begun = await get(`/slack/begin?id=${ID}`)
    const asked = new URL(begun.headers.get("location")!)
    expect(asked.origin + asked.pathname).toBe(SLACK_AUTHORIZATION_URL)
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      response_type: "code",
      client_id: "123.456",
      redirect_uri: `${ORIGIN}/slack/callback`,
      state: ID,
      scope: SLACK_SCOPE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    })
    browser.cookie = begun.headers.get("set-cookie")!.split(";")[0]!
    const code = await shownCode(await get(`/slack/callback?${new URLSearchParams({ state: ID, code: "slack-code" })}`, browser.cookie))

    const claimed = await claimSlack(code)
    expect([claimed.status, await claimed.json()]).toEqual([200, {
      ok: true,
      authed_user: { id: "U1", scope: "search:read.public,im:history,users:read", access_token: "xoxp-1-person", token_type: "user" },
      team: { id: "T1", name: "Honest Digital" },
    }])
    expect(sentToGoogle(SLACK_TOKEN_URL)).toEqual([{
      grant_type: "authorization_code",
      code: "slack-code",
      code_verifier: VERIFIER,
      redirect_uri: `${ORIGIN}/slack/callback`,
      client_id: "123.456",
      client_secret: "slack-secret",
    }])
    expect(signIns.stored(`slack:${ID}`)).toBeNull()
  })

  it("passes Slack's refusal of the code on, and drops a grant beyond what was asked", async () => {
    await startSlack()
    google.mockResolvedValueOnce(Response.json({ ok: false, error: "invalid_code", warning: "kept at Slack" }))
    const refused = await claimSlack(await shownCode(await signedInToSlack({ cookie: "" })))
    expect([refused.status, await refused.json()]).toEqual([200, { ok: false, error: "invalid_code" }])

    await startSlack()
    google.mockResolvedValueOnce(Response.json({ ...SLACK_ANSWER, authed_user: { ...SLACK_ANSWER.authed_user, scope: "search:read.public,chat:write" } }))
    const wider = await claimSlack(await shownCode(await signedInToSlack({ cookie: "" })))
    expect([wider.status, await wider.json()]).toEqual([400, { error: "invalid_scope" }])
  })

  it("asks Slack for no scope Cogpit does not use, names Slack on its page, and keeps Slack's sign-ins apart from Google's", async () => {
    expect(await (await startSlack(ID, "admin chat:write")).json()).toEqual({ error: "invalid_scope" })
    expect(await (await startSlack(ID, `${GMAIL}`)).json()).toEqual({ error: "invalid_scope" })

    await startSlack()
    const denied = await signedInToSlack({ cookie: "" }, { state: ID, error: "access_denied" })
    expect(await denied.text()).toContain("Sign-in cancelled")
    await startSlack("b".repeat(43))
    const browser: Browser = { cookie: "" }
    const begun = await get(`/slack/begin?id=${"b".repeat(43)}`)
    browser.cookie = begun.headers.get("set-cookie")!.split(";")[0]!
    const refused = await get(`/slack/callback?${new URLSearchParams({ state: "b".repeat(43), error: "invalid_team" })}`, browser.cookie)
    expect(await refused.text()).toContain("Slack did not sign you in")
    // Slack names no issuer: an answer that claims one is not Slack's.
    expect((await get(`/slack/callback?${new URLSearchParams({ state: ID, code: "c", iss: "https://accounts.google.com" })}`)).status).toBe(400)

    const other = "c".repeat(43)
    await start(other)
    expect([(await post("/slack/claim", { id: other, codeVerifier: VERIFIER, proof: "" })).status, signIns.stored(`google:${other}`)]).toEqual([410, expect.anything()])
    expect((await post("/slack/token", { refresh_token: "r" })).status).toBe(404)
  })

  it("answers 503 for Slack alone until its app is set, and Google goes on", async () => {
    env = { ...env, SLACK_CLIENT_SECRET: undefined }
    expect((await get("/slack/config")).status).toBe(503)
    expect((await startSlack()).status).toBe(503)
    expect((await get("/google/config")).status).toBe(200)
  })
})
