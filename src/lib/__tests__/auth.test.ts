import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  isRemoteClient,
  clearToken,
  checkAuthSession,
  logoutSession,
  authFetch,
  hubFetch,
  authUrl,
  getServerHello,
  getServerSignIn,
  refreshServerHello,
  __resetServerHelloForTest,
} from "@/lib/auth"
import { __resetDeviceRevisionsForTest, LOCAL_DEVICE_ID, recordDeviceConnectionRevision } from "@/lib/device"
import { onGate } from "@/lib/gateEvents"
import { EXPECTED_DEVICE_REVISION_HEADER } from "../../../shared/contracts/hub"
import { EXPECTED_ACCOUNT_HEADER, GATE_HEADER } from "../../../shared/contracts/identity"
import { SESSION_ACCESS_CHANGED_EVENT, SESSION_ACCESS_LOST_EVENT } from "@/lib/sessionAccessEvents"

function setHostname(hostname: string) {
  Object.defineProperty(window, "location", {
    value: { hostname },
    writable: true,
    configurable: true,
  })
}

function setLocation(hostname: string, pathname: string) {
  Object.defineProperty(window, "location", {
    value: { hostname, pathname },
    writable: true,
    configurable: true,
  })
}

describe("auth", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
    __resetServerHelloForTest()
  })

  afterEach(() => setHostname("localhost"))

  describe("getServerHello", () => {
    it("reports account sign-in and its open setup from the same cached probe", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ edition: "team", signIn: "account", setupRequired: true }), { status: 200 }),
      )

      await expect(getServerHello()).resolves.toEqual({ edition: "team", signIn: "account", setupRequired: true })
      await expect(getServerSignIn()).resolves.toBe("account")
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    it("treats a missing or non-boolean setupRequired as closed", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ edition: "team", signIn: "account", setupRequired: "yes" }), { status: 200 }),
      )
      await expect(getServerHello()).resolves.toEqual({ edition: "team", signIn: "account", setupRequired: false })
    })

    it("never reports a setup for password sign-in", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ setupRequired: true }), { status: 200 }),
      )
      await expect(getServerHello()).resolves.toEqual({ edition: "personal", signIn: "password", setupRequired: false })
    })

    it("treats an unknown edition as personal and an unknown sign-in as the password", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ app: "cogpit", edition: "enterprise", signIn: "oauth" }), { status: 200 }),
      )
      await expect(getServerHello()).resolves.toEqual({ edition: "personal", signIn: "password", setupRequired: false })
    })

    it("refreshes the cache after the setup closes", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ edition: "team", signIn: "account", setupRequired: true }), { status: 200 }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ edition: "team", signIn: "account", setupRequired: false }), { status: 200 }),
        )

      await expect(getServerHello()).resolves.toMatchObject({ setupRequired: true })
      await expect(refreshServerHello()).resolves.toMatchObject({ setupRequired: false })
      // The refreshed answer replaces the cache — later readers see it too.
      await expect(getServerHello()).resolves.toMatchObject({ setupRequired: false })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe("getServerSignIn", () => {
    it("fetches /api/hello once and caches the result", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ signIn: "account" }), { status: 200 }),
      )

      await expect(getServerSignIn()).resolves.toBe("account")
      await expect(getServerSignIn()).resolves.toBe("account")
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(fetchSpy).toHaveBeenCalledWith("/api/hello", expect.objectContaining({
        credentials: "same-origin",
        cache: "no-store",
      }))
    })

    it("shares one in-flight request between concurrent callers", async () => {
      let resolveHello!: (r: Response) => void
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockReturnValue(
        new Promise((resolve) => { resolveHello = resolve }),
      )

      const first = getServerSignIn()
      const second = getServerSignIn()
      resolveHello(new Response(JSON.stringify({ signIn: "account" }), { status: 200 }))

      await expect(first).resolves.toBe("account")
      await expect(second).resolves.toBe("account")
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    it("treats a failed probe as password sign-in without caching the failure", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ signIn: "account" }), { status: 200 }))

      await expect(getServerSignIn()).resolves.toBe("password")
      await expect(getServerSignIn()).resolves.toBe("account")
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })

    it("treats a missing sign-in value as the password", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ app: "cogpit" }), { status: 200 }),
      )
      await expect(getServerSignIn()).resolves.toBe("password")
    })
  })

  describe("isRemoteClient", () => {
    it.each(["localhost", "127.0.0.1", "::1"])("treats %s as local", (hostname) => {
      setHostname(hostname)
      expect(isRemoteClient()).toBe(false)
    })

    it.each(["example.com", "192.168.1.100"])("treats %s as remote", (hostname) => {
      setHostname(hostname)
      expect(isRemoteClient()).toBe(true)
    })

    it.each(["[::1]", "[0:0:0:0:0:0:0:1]"])(
      "treats bracketed IPv6 loopback %s as local",
      (hostname) => {
        setHostname(hostname)
        expect(isRemoteClient()).toBe(false)
      },
    )
  })

  describe("legacy token removal", () => {
    it("clears both legacy browser storage locations", () => {
      localStorage.setItem("cogpit-network-token", "local")
      sessionStorage.setItem("cogpit-network-token", "session")
      clearToken()
      expect(localStorage.getItem("cogpit-network-token")).toBeNull()
      expect(sessionStorage.getItem("cogpit-network-token")).toBeNull()
    })
  })

  describe("cookie session lifecycle", () => {
    it("treats local clients as authenticated without a request", async () => {
      setHostname("localhost")
      const fetchSpy = vi.spyOn(globalThis, "fetch")
      await expect(checkAuthSession()).resolves.toBe(true)
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it("checks the protected session endpoint with same-origin credentials", async () => {
      setHostname("example.com")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }))

      await expect(checkAuthSession()).resolves.toBe(true)
      expect(fetchSpy).toHaveBeenCalledWith("/api/auth/session", expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      }))
      const headers = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>
      expect(headers["X-Cogpit-Client"]).toBe("1")
    })

    it("returns false for an expired session or network failure", async () => {
      setHostname("example.com")
      const fetchSpy = vi.spyOn(globalThis, "fetch")
      fetchSpy.mockResolvedValueOnce(new Response("", { status: 401 }))
      await expect(checkAuthSession()).resolves.toBe(false)
      fetchSpy.mockRejectedValueOnce(new Error("offline"))
      await expect(checkAuthSession()).resolves.toBe(false)
    })

    it("checks the session endpoint for local clients once the server is known to sign in with accounts", async () => {
      setHostname("localhost")
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ signIn: "account" }), { status: 200 }))
        .mockResolvedValueOnce(new Response("{}", { status: 200 }))

      await getServerSignIn()
      await expect(checkAuthSession()).resolves.toBe(true)
      expect(fetchSpy).toHaveBeenLastCalledWith("/api/auth/session", expect.objectContaining({
        credentials: "same-origin",
      }))
    })

    it("logs out through the protected endpoint without exposing a token", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"))
      await logoutSession()
      expect(fetchSpy).toHaveBeenCalledWith("/api/auth/logout", expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      }))
      const headers = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>
      expect(headers["X-Cogpit-Client"]).toBe("1")
    })
  })

  describe("authFetch", () => {
    it("uses the HttpOnly cookie transport and client header", async () => {
      setHostname("example.com")
      const response = new Response("ok")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response)

      await expect(authFetch("/api/test")).resolves.toBe(response)
      const [, init] = fetchSpy.mock.calls[0]
      const headers = init?.headers as Headers
      expect(init?.credentials).toBe("same-origin")
      expect(headers.get("Authorization")).toBeNull()
      expect(headers.get("X-Cogpit-Client")).toBe("1")
    })

    it("sends reads behind what the user waits for, unless the caller asks for more", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))

      await authFetch("/api/poll")
      await authFetch("/api/transcript", { priority: "high" })
      await authFetch("/api/send", { method: "POST" })
      expect(fetchSpy.mock.calls.map(([, init]) => init?.priority)).toEqual(["low", "high", "auto"])
    })

    it("applies the active device prefix only to device-scoped API calls", async () => {
      setLocation("example.com", "/d/dev_x/")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))

      await authFetch("/api/data")
      await authFetch("/api/hub/devices")
      expect(fetchSpy.mock.calls[0][0]).toBe("/hub/dev_x/api/data")
      expect(fetchSpy.mock.calls[1][0]).toBe("/api/hub/devices")
    })

    it("sends a pinned request to its machine, with the hub revision and the account it was pinned at", async () => {
      setLocation("example.com", "/d/dev_x/")
      recordDeviceConnectionRevision("dev_y", 3)
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))
      const pin = { deviceId: "dev_y", revision: 3, account: "u_alice", current: () => true }

      await authFetch("/api/connections/x/key", { method: "POST", pin })
      await authFetch("/api/connections/x/key", { method: "POST", pin: { ...pin, deviceId: LOCAL_DEVICE_ID, revision: 0 } })
      await authFetch("/api/connections/x/key", { method: "POST", pin: { ...pin, deviceId: LOCAL_DEVICE_ID, revision: 0, account: null } })

      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(["/hub/dev_y/api/connections/x/key", "/api/connections/x/key", "/api/connections/x/key"])
      const sent = (name: string) => fetchSpy.mock.calls.map(([, init]) => (init?.headers as Headers).get(name))
      // The hub checks both before it forwards; this machine's own server checks the account its session cookie is now.
      expect(sent(EXPECTED_DEVICE_REVISION_HEADER)).toEqual(["3", null, null])
      expect(sent(EXPECTED_ACCOUNT_HEADER)).toEqual(["u_alice", "u_alice", null])
      __resetDeviceRevisionsForTest()
    })

    it("does not prefix local-device API calls", async () => {
      setLocation("localhost", "/-Users-foo/sess")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))
      await authFetch("/api/data")
      expect(fetchSpy.mock.calls[0][0]).toBe("/api/data")
    })

    it("fires auth-required on a remote 401", async () => {
      setHostname("example.com")
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 401 }))
      const handler = vi.fn()
      window.addEventListener("cogpit-auth-required", handler)

      await expect(authFetch("/api/secure")).rejects.toThrow("Authentication required")
      expect(handler).toHaveBeenCalledOnce()
      window.removeEventListener("cogpit-auth-required", handler)
    })

    it("passes a local 401 through without changing auth state", async () => {
      setHostname("localhost")
      const response = new Response("", { status: 401 })
      vi.spyOn(globalThis, "fetch").mockResolvedValue(response)
      await expect(authFetch("/api/secure")).resolves.toBe(response)
    })

    it("re-probes the sign-in after a failed hello when a local request gets a 401, and gates if it resolves to accounts", async () => {
      setHostname("localhost")
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("offline")) // boot hello probe fails → password assumed, uncached
        .mockResolvedValueOnce(new Response("", { status: 401 })) // the gated API request
        .mockResolvedValueOnce(new Response(JSON.stringify({ signIn: "account" }), { status: 200 })) // re-probe
      await expect(getServerSignIn()).resolves.toBe("password")
      const handler = vi.fn()
      window.addEventListener("cogpit-auth-required", handler)

      await expect(authFetch("/api/secure")).rejects.toThrow("Authentication required")
      expect(handler).toHaveBeenCalledOnce()
      expect(fetchSpy.mock.calls[2][0]).toBe("/api/hello")
      window.removeEventListener("cogpit-auth-required", handler)
    })

    it("passes the 401 through when the re-probe still cannot identify account sign-in", async () => {
      setHostname("localhost")
      vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(new Response("", { status: 401 }))
        .mockRejectedValueOnce(new Error("still offline"))
      await expect(getServerSignIn()).resolves.toBe("password")
      const handler = vi.fn()
      window.addEventListener("cogpit-auth-required", handler)

      const res = await authFetch("/api/secure")
      expect(res.status).toBe(401)
      expect(handler).not.toHaveBeenCalled()
      window.removeEventListener("cogpit-auth-required", handler)
    })

    it("does not re-probe on a local 401 when the server positively signs in with the password", async () => {
      setHostname("localhost")
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ signIn: "password" }), { status: 200 }))
        .mockResolvedValueOnce(new Response("", { status: 401 }))
      await expect(getServerSignIn()).resolves.toBe("password")

      const res = await authFetch("/api/secure")
      expect(res.status).toBe(401)
      expect(fetchSpy).toHaveBeenCalledTimes(2) // hello + request — no re-probe
    })

    it("fires auth-required on a local 401 once the server is known to sign in with accounts", async () => {
      setHostname("localhost")
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ signIn: "account" }), { status: 200 }))
        .mockResolvedValue(new Response("", { status: 401 }))
      await getServerSignIn()
      const handler = vi.fn()
      window.addEventListener("cogpit-auth-required", handler)

      await expect(authFetch("/api/secure")).rejects.toThrow("Authentication required")
      expect(handler).toHaveBeenCalledOnce()
      window.removeEventListener("cogpit-auth-required", handler)
    })

    it("preserves request options and headers", async () => {
      setHostname("example.com")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))

      await authFetch("/api/data", {
        method: "POST",
        body: "hello",
        headers: {
          Authorization: "Bearer legacy-browser-token",
          "Content-Type": "application/json",
          "X-Custom": "value",
        },
      })
      const [, init] = fetchSpy.mock.calls[0]
      const headers = init?.headers as Headers
      expect(init?.method).toBe("POST")
      expect(init?.body).toBe("hello")
      expect(headers.get("Content-Type")).toBe("application/json")
      expect(headers.get("X-Custom")).toBe("value")
      expect(headers.get("Authorization")).toBeNull()
    })

    async function captureUnreachable(response: Response): Promise<CustomEvent[]> {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(response)
      const events: CustomEvent[] = []
      const handler = (event: Event) => void events.push(event as CustomEvent)
      window.addEventListener("cogpit-device-unreachable", handler)
      await authFetch("/api/data")
      window.removeEventListener("cogpit-device-unreachable", handler)
      return events
    }

    it("dispatches device-unreachable when the hub could not reach the device", async () => {
      setLocation("localhost", "/d/dev_x/")
      const events = await captureUnreachable(new Response("bad gateway", {
        status: 502,
        headers: { "X-Cogpit-Device": "dev_x", "X-Cogpit-Hub-Error": "DEVICE_UNREACHABLE" },
      }))
      expect(events[0].detail).toEqual({ deviceId: "dev_x", reason: "DEVICE_UNREACHABLE" })
    })

    it("reports a rejected hub credential as its own reason", async () => {
      setLocation("localhost", "/d/dev_x/")
      const events = await captureUnreachable(new Response("bad gateway", {
        status: 502,
        headers: { "X-Cogpit-Device": "dev_x", "X-Cogpit-Hub-Error": "DEVICE_AUTH_FAILED" },
      }))
      expect(events[0].detail).toEqual({ deviceId: "dev_x", reason: "DEVICE_AUTH_FAILED" })
    })

    it("reports a device's refusal of the account as its own reason", async () => {
      setLocation("localhost", "/d/dev_x/")
      const events = await captureUnreachable(new Response("bad gateway", {
        status: 502,
        headers: { "X-Cogpit-Device": "dev_x", "X-Cogpit-Hub-Error": "DEVICE_REFUSED" },
      }))
      expect(events[0].detail).toEqual({ deviceId: "dev_x", reason: "DEVICE_REFUSED" })
    })

    it("stays quiet when the DEVICE itself answers 502 — it is still reachable", async () => {
      setLocation("localhost", "/d/dev_x/")
      // The hub pipes a device-origin error through verbatim and stamps
      // X-Cogpit-Device on it, so only the absent hub-error header separates
      // "the CLI runtime is down" from "the box is offline".
      const events = await captureUnreachable(new Response(
        JSON.stringify({ available: false, error: "Claude runtime unavailable" }),
        { status: 502, headers: { "X-Cogpit-Device": "dev_x" } },
      ))
      expect(events).toEqual([])
    })

    it("stays quiet when the hub only reports changed connection settings", async () => {
      setLocation("localhost", "/d/dev_x/")
      const events = await captureUnreachable(new Response("changed", {
        status: 502,
        headers: { "X-Cogpit-Device": "dev_x", "X-Cogpit-Hub-Error": "DEVICE_CONNECTION_CHANGED" },
      }))
      expect(events).toEqual([])
    })
  })

  describe("session access refusals", () => {
    const SESSION = "00000000-0000-4000-8000-000000000001"

    let listening: AbortController
    beforeEach(() => { listening = new AbortController() })
    afterEach(() => listening.abort())

    function capture(): Array<{ type: string; sessionId: unknown }> {
      const events: Array<{ type: string; sessionId: unknown }> = []
      for (const type of [SESSION_ACCESS_LOST_EVENT, SESSION_ACCESS_CHANGED_EVENT, "cogpit-auth-required"]) {
        window.addEventListener(type, (event) => {
          events.push({ type, sessionId: (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId })
        }, { signal: listening.signal })
      }
      return events
    }

    function refusal(status: number, level: string, sessionId?: string): Response {
      const headers: Record<string, string> = { "X-Cogpit-Session-Access": level }
      if (sessionId) headers["X-Cogpit-Session-Id"] = sessionId
      return new Response("{}", { status, headers })
    }

    it("reports a hidden session as lost and a lower level as changed, without touching auth", async () => {
      setHostname("remote.example")
      const events = capture()
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(refusal(404, "none", SESSION))
        .mockResolvedValueOnce(refusal(403, "view", SESSION))

      expect((await authFetch("/api/session-status/x")).status).toBe(404)
      expect((await authFetch("/api/send-message", { method: "POST" })).status).toBe(403)
      expect(events).toEqual([
        { type: SESSION_ACCESS_LOST_EVENT, sessionId: SESSION },
        { type: SESSION_ACCESS_CHANGED_EVENT, sessionId: SESSION },
      ])
    })

    it("says which refusals came from a request the user did not make, and never sends that on", async () => {
      const background: unknown[] = []
      window.addEventListener(SESSION_ACCESS_LOST_EVENT, (event) => {
        background.push((event as CustomEvent<{ background?: unknown }>).detail?.background)
      }, { signal: listening.signal })
      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(refusal(404, "none", SESSION))
        .mockResolvedValueOnce(refusal(404, "none", SESSION))

      await authFetch("/api/sessions/-work/x.jsonl?tail=30", { background: true })
      await authFetch("/api/sessions/-work/x.jsonl?tail=30")

      expect(background).toEqual([true, false])
      expect(fetchSpy.mock.calls[0][1]).not.toHaveProperty("background")
    })

    it("stays quiet for a refusal that names no session or no level it knows", async () => {
      const events = capture()
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(refusal(404, "none"))
        .mockResolvedValueOnce(refusal(403, "admin", SESSION))
        .mockResolvedValueOnce(new Response("{}", { status: 404 }))

      for (let i = 0; i < 3; i += 1) await authFetch("/api/x")
      expect(events).toEqual([])
    })
  })

  describe("gate refusals", () => {
    function gateRefusal(status: number, gate?: string): Response {
      return new Response(JSON.stringify({ error: "Not now", code: "GATED" }), {
        status,
        headers: gate ? { [GATE_HEADER]: gate } : {},
      })
    }

    async function gatesAnnounced(...responses: Response[]): Promise<number> {
      const gated = vi.fn()
      const stop = onGate(gated)
      const fetchMock = vi.spyOn(globalThis, "fetch")
      try {
        for (const response of responses) {
          fetchMock.mockResolvedValueOnce(response)
          await authFetch("/api/projects")
        }
      } finally {
        stop()
      }
      return gated.mock.calls.length
    }

    it("announces each request refused behind the gate, without touching auth", async () => {
      setHostname("remote.example")
      const authRequired = vi.fn()
      window.addEventListener("cogpit-auth-required", authRequired)

      expect(await gatesAnnounced(gateRefusal(403, "paused"), gateRefusal(403, "anything"))).toBe(2)
      expect(authRequired).not.toHaveBeenCalled()
      window.removeEventListener("cogpit-auth-required", authRequired)
    })

    it("stays quiet for a refusal that does not name a gate, or one that is not a 403", async () => {
      expect(await gatesAnnounced(gateRefusal(403), gateRefusal(500, "paused"))).toBe(0)
    })
  })

  describe("hubFetch", () => {
    it("keeps hub calls hub-local and uses cookie credentials", async () => {
      setLocation("example.com", "/d/dev_x/")
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))
      await hubFetch("/api/network-info")

      expect(fetchSpy.mock.calls[0][0]).toBe("/api/network-info")
      const init = fetchSpy.mock.calls[0][1]
      const headers = init?.headers as Headers
      expect(init?.credentials).toBe("same-origin")
      expect(headers.get("Authorization")).toBeNull()
      expect(headers.get("X-Cogpit-Client")).toBe("1")
    })
  })

  describe("authUrl", () => {
    it("never places browser credentials in URLs", () => {
      setHostname("example.com")
      localStorage.setItem("cogpit-network-token", "must-not-leak")
      expect(authUrl("/api/events?foo=bar")).toBe("/api/events?foo=bar")
      expect(authUrl("/api/events?foo=bar")).not.toContain("token=")
    })

    it("still applies the active device prefix", () => {
      setLocation("example.com", "/d/dev_x/")
      expect(authUrl("/api/events")).toBe("/hub/dev_x/api/events")
    })
  })
})
