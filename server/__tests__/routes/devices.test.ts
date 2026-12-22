// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

// ── Mocks ─────────────────────────────────────────────────────────────────
// registry + device-client are authored in parallel; we mock them to the plan
// contracts so these route tests stand alone.

vi.mock("../../helpers", () => ({
  sendJson: (res: { statusCode: number; setHeader: (n: string, v: string) => void; end: (d: string) => void }, status: number, data: unknown) => {
    res.statusCode = status
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify(data))
  },
}))

vi.mock("../../routes/hello", () => ({
  getInstanceId: () => "self-instance",
  registerHelloRoutes: vi.fn(),
}))

vi.mock("../../hub/registry", () => ({
  getDevice: vi.fn(),
  listDevices: vi.fn(),
  addDevice: vi.fn(),
  updateDevice: vi.fn(),
  updateDeviceIfConnectionMatches: vi.fn(),
  removeDevice: vi.fn(),
  reorderDevices: vi.fn(),
  sameDeviceConnection: (a: Record<string, unknown>, b: Record<string, unknown>) => (
    a.id === b.id
    && a.host === b.host
    && a.port === b.port
    && a.tls === b.tls
    && a.auth === b.auth
    && a.username === b.username
    && a.password === b.password
    && (a.connectionRevision ?? 0) === (b.connectionRevision ?? 0)
  ),
  validateDeviceHost: vi.fn(),
  setDeviceRuntime: vi.fn(),
}))

vi.mock("../../hub/device-client", () => {
  class DeviceAuthError extends Error {}
  class DeviceRefusedError extends Error {
    constructor(_deviceId: string, message: string) {
      super(message)
    }
  }
  class DeviceUnreachableError extends Error {}
  return {
    getDeviceToken: vi.fn(),
    invalidateDeviceToken: vi.fn(),
    DeviceAuthError,
    DeviceRefusedError,
    DeviceUnreachableError,
  }
})

vi.mock("../../hub/connection-invalidation", () => ({
  invalidateDeviceConnections: vi.fn(),
  onDeviceConnectionsInvalidated: vi.fn(),
}))

import {
  getDevice,
  listDevices,
  addDevice,
  updateDevice,
  updateDeviceIfConnectionMatches,
  removeDevice,
  reorderDevices,
  validateDeviceHost,
  setDeviceRuntime,
} from "../../hub/registry"
import {
  getDeviceToken,
  invalidateDeviceToken,
  DeviceAuthError,
  DeviceRefusedError,
  DeviceUnreachableError,
} from "../../hub/device-client"
import { invalidateDeviceConnections } from "../../hub/connection-invalidation"
import type { Middleware } from "../../helpers"
import { collectRoutes, getRouteHandler } from "../http-fixtures"
import { registerDeviceRoutes } from "../../routes/devices"

const mockedGetDevice = vi.mocked(getDevice)
const mockedListDevices = vi.mocked(listDevices)
const mockedAddDevice = vi.mocked(addDevice)
const mockedUpdateDevice = vi.mocked(updateDevice)
const mockedUpdateDeviceIfConnectionMatches = vi.mocked(updateDeviceIfConnectionMatches)
const mockedRemoveDevice = vi.mocked(removeDevice)
const mockedReorderDevices = vi.mocked(reorderDevices)
const mockedValidateDeviceHost = vi.mocked(validateDeviceHost)
const mockedSetDeviceRuntime = vi.mocked(setDeviceRuntime)
const mockedGetDeviceToken = vi.mocked(getDeviceToken)
const mockedInvalidateDeviceToken = vi.mocked(invalidateDeviceToken)
const mockedInvalidateDeviceConnections = vi.mocked(invalidateDeviceConnections)

// ── fetch helpers ──────────────────────────────────────────────────────────

interface FakeResOpts {
  status?: number
  contentType?: string
  json?: unknown
  jsonThrows?: boolean
}

function fakeResponse(opts: FakeResOpts = {}) {
  const status = opts.status ?? 200
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? (opts.contentType ?? "application/json") : null,
    },
    json: async () => {
      if (opts.jsonThrows) throw new Error("bad json")
      return opts.json
    },
  }
}

const helloOk = { app: "cogpit", hubApi: 1, name: "remote-mac", instanceId: "remote-instance" }

function mockFetch() {
  const fn = vi.fn()
  vi.stubGlobal("fetch", fn)
  return fn
}

// ── mock req/res ────────────────────────────────────────────────────────────

function createMockReqRes(
  method: string,
  url: string,
  body?: unknown,
  // Mutations require the X-Cogpit-Client CSRF header; default it in so the
  // common-case tests exercise the real (authorized) path. Pass {} to omit it.
  headers: Record<string, string> = { "x-cogpit-client": "1" },
) {
  const dataHandlers: ((chunk: Buffer) => void)[] = []
  const endHandlers: (() => void)[] = []
  let statusCode = 200
  let endData = ""
  let resolveDone: () => void
  const done = new Promise<void>((r) => { resolveDone = r })
  const req = {
    method,
    url,
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "data") dataHandlers.push(handler as (chunk: Buffer) => void)
      if (event === "end") endHandlers.push(handler as () => void)
      return req
    }),
    socket: { remoteAddress: "192.168.1.100" },
    headers,
  }
  const res = {
    get statusCode() { return statusCode },
    set statusCode(v: number) { statusCode = v },
    setHeader: vi.fn(),
    end: vi.fn((data?: string) => { endData = data || ""; resolveDone() }),
    _getData: () => endData,
    _getStatus: () => statusCode,
  }
  const next = vi.fn()
  const sendBody = () => {
    if (body !== undefined) {
      const raw = typeof body === "string" ? body : JSON.stringify(body)
      for (const h of dataHandlers) h(Buffer.from(raw))
    }
    for (const h of endHandlers) h()
  }
  return { req, res, next, sendBody, done }
}

function getHandler(): Middleware {
  return getRouteHandler(collectRoutes(registerDeviceRoutes), "/api/hub/devices")
}

/** Drive a body-reading handler: invoke, flush the body, await the response. */
async function drive(method: string, url: string, body?: unknown, headers?: Record<string, string>) {
  const handler = getHandler()
  const { req, res, next, sendBody, done } = createMockReqRes(method, url, body, headers)
  handler(req as never, res as never, next)
  sendBody()
  await done
  return { res, next }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  mockedValidateDeviceHost.mockReturnValue(null)
  mockedUpdateDevice.mockImplementation(async (id, patch) => {
    const current = mockedGetDevice(id)
    if (!current) return undefined
    return {
      ...current,
      ...patch,
      username: patch.username === null ? undefined : (patch.username ?? current.username),
    }
  })
  mockedUpdateDeviceIfConnectionMatches.mockImplementation(async (id, _expected, patch) => {
    const current = mockedGetDevice(id)
    if (!current) return { status: "missing" }
    return {
      status: "updated",
      device: {
        ...current,
        ...patch,
        connectionRevision: (current.connectionRevision ?? 0) + 1,
        username: patch.username === null ? undefined : (patch.username ?? current.username),
      },
    }
  })
})

// ── GET /api/hub/devices ────────────────────────────────────────────────────

describe("GET /api/hub/devices", () => {
  it("returns the sanitized device list", () => {
    const handler = getHandler()
    const devices = [{ id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", addedAt: 1 }]
    mockedListDevices.mockReturnValue(devices as never)
    const { req, res, next } = createMockReqRes("GET", "/")

    handler(req as never, res as never, next)

    expect(JSON.parse(res._getData())).toEqual({ devices })
    expect(res._getStatus()).toBe(200)
  })

  it("calls next for unsupported methods on the collection", () => {
    const handler = getHandler()
    const { req, res, next } = createMockReqRes("PUT", "/")
    handler(req as never, res as never, next)
    expect(next).toHaveBeenCalled()
  })
})

// ── POST /api/hub/devices/probe ─────────────────────────────────────────────

describe("POST /api/hub/devices/probe", () => {
  it("rejects a missing host", async () => {
    const { res } = await drive("POST", "/probe", {})
    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("BAD_REQUEST")
  })

  it("rejects a host that fails validateDeviceHost before fetching (SSRF guard)", async () => {
    const fetchFn = mockFetch()
    mockedValidateDeviceHost.mockReturnValue("Loopback hosts are not allowed")

    const { res } = await drive("POST", "/probe", { host: "127.0.0.1" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("INVALID_HOST")
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedValidateDeviceHost).toHaveBeenCalledWith("127.0.0.1", false)
  })

  it("threads allowLocalTunnel through to validateDeviceHost when probing", async () => {
    mockFetch().mockResolvedValueOnce(fakeResponse({ json: helloOk }))

    const { res } = await drive("POST", "/probe", { host: "127.0.0.1", allowLocalTunnel: true })

    expect(res._getStatus()).toBe(200)
    expect(mockedValidateDeviceHost).toHaveBeenCalledWith("127.0.0.1", true)
  })

  it("returns ok:true with the hello payload for a cogpit device", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2", port: 19384 })

    const body = JSON.parse(res._getData())
    expect(body).toEqual({ ok: true, hello: helloOk })
    expect(fetchFn).toHaveBeenCalledWith("http://10.0.0.2:19384/api/hello", expect.anything())
  })

  it("returns UNREACHABLE when the fetch rejects", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockRejectedValueOnce(new Error("ECONNREFUSED"))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" })

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, code: "UNREACHABLE" })
  })

  it("returns LEGACY_NO_HELLO for a 200 text/html SPA fallback", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ status: 200, contentType: "text/html" }))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" })

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, code: "LEGACY_NO_HELLO" })
  })

  it("returns NOT_COGPIT for a non-JSON response", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ status: 404, contentType: "text/plain" }))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" })

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, code: "NOT_COGPIT" })
  })

  it("returns NOT_COGPIT for JSON that is not a cogpit hello", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: { app: "something-else" } }))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" })

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, code: "NOT_COGPIT" })
  })

  it("probes over https with a 443 default port when tls is set", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))

    const { res } = await drive("POST", "/probe", { host: "cogpit.example.com", tls: true })

    expect(JSON.parse(res._getData())).toEqual({ ok: true, hello: helloOk })
    expect(fetchFn).toHaveBeenCalledWith("https://cogpit.example.com:443/api/hello", expect.anything())
  })

  it("keeps an explicit port when tls is set", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))

    await drive("POST", "/probe", { host: "cogpit.example.com", port: 8443, tls: true })

    expect(fetchFn).toHaveBeenCalledWith("https://cogpit.example.com:8443/api/hello", expect.anything())
  })

  it("returns SELF_ADD when the device is this hub", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: { app: "cogpit", instanceId: "self-instance" } }))

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" })

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, code: "SELF_ADD" })
  })
})

// ── POST /api/hub/devices (add) ─────────────────────────────────────────────

describe("POST /api/hub/devices", () => {
  it("rejects an invalid host before probing", async () => {
    const fetchFn = mockFetch()
    mockedValidateDeviceHost.mockReturnValue("Loopback hosts are not allowed")

    const { res } = await drive("POST", "/", { host: "127.0.0.1", password: "pw" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("INVALID_HOST")
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("returns 502 UNREACHABLE when the probe fails", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockRejectedValueOnce(new Error("timeout"))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw" })

    expect(res._getStatus()).toBe(502)
    expect(JSON.parse(res._getData()).code).toBe("UNREACHABLE")
  })

  it("saves a password device after a successful probe + verify", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // probe
      .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
    mockedAddDevice.mockReturnValue({
      id: "dev_new", name: "remote-mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", addedAt: 123,
    } as never)

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw" })

    expect(res._getStatus()).toBe(201)
    const body = JSON.parse(res._getData())
    expect(body.device.id).toBe("dev_new")
    expect(body.device.password).toBeUndefined()
    expect(mockedAddDevice).toHaveBeenCalledWith(expect.objectContaining({ auth: "password", password: "pw" }))
    expect(mockedSetDeviceRuntime).toHaveBeenCalledWith("dev_new", expect.objectContaining({ authState: "ok" }))
  })

  it("probes, verifies, and saves a tls device over https", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // probe
      .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
    mockedAddDevice.mockReturnValue({
      id: "dev_tls", name: "remote-mac", host: "cogpit.example.com", port: 443,
      tls: true, auth: "password", password: "pw", addedAt: 123,
    } as never)

    const { res } = await drive("POST", "/", { host: "cogpit.example.com", tls: true, password: "pw" })

    expect(res._getStatus()).toBe(201)
    expect(fetchFn).toHaveBeenNthCalledWith(1, "https://cogpit.example.com:443/api/hello", expect.anything())
    expect(fetchFn).toHaveBeenNthCalledWith(2, "https://cogpit.example.com:443/api/auth/verify", expect.anything())
    expect(mockedAddDevice).toHaveBeenCalledWith(expect.objectContaining({ tls: true, port: 443 }))
    expect(JSON.parse(res._getData()).device.tls).toBe(true)
  })

  it("surfaces BAD_PASSWORD from the device", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 401, json: { valid: false } }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "wrong" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("BAD_PASSWORD")
    expect(mockedAddDevice).not.toHaveBeenCalled()
  })

  it("surfaces NETWORK_DISABLED (device 403)", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 403 }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw" })

    expect(JSON.parse(res._getData()).code).toBe("NETWORK_DISABLED")
  })

  it("surfaces NOT_CONFIGURED (device 503)", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 503 }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw" })

    expect(JSON.parse(res._getData()).code).toBe("NOT_CONFIGURED")
  })

  it("requires a password unless allowLocalTunnel is set", async () => {
    mockFetch().mockResolvedValueOnce(fakeResponse({ json: helloOk }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("PASSWORD_REQUIRED")
  })

  it("registers a tunnel device with auth:none when allowLocalTunnel is set", async () => {
    mockFetch().mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedAddDevice.mockReturnValue({
      id: "dev_tunnel", name: "remote-mac", host: "127.0.0.1", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("POST", "/", { host: "127.0.0.1", allowLocalTunnel: true })

    expect(res._getStatus()).toBe(201)
    expect(mockedAddDevice).toHaveBeenCalledWith(expect.objectContaining({ auth: "none" }))
    expect(mockedValidateDeviceHost).toHaveBeenCalledWith("127.0.0.1", true)
  })
})

// ── Device usernames (team devices) ─────────────────────────────────────────

describe("device usernames", () => {
  it("verifies and saves a username-carrying device (trimmed + lowercased)", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // probe
      .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
    mockedAddDevice.mockReturnValue({
      id: "dev_user", name: "remote-mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", username: "alice", addedAt: 123,
    } as never)

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw", username: " Alice " })

    expect(res._getStatus()).toBe(201)
    const [, verifyInit] = fetchFn.mock.calls[1]
    expect((verifyInit as RequestInit).headers).toMatchObject({ authorization: "Bearer alice:pw" })
    expect(mockedAddDevice).toHaveBeenCalledWith(
      expect.objectContaining({ username: "alice", password: "pw", auth: "password" }),
    )
    const body = JSON.parse(res._getData())
    expect(body.device.username).toBe("alice")
    expect(body.device.password).toBeUndefined()
  })

  it("surfaces a refusal that stands as ACCOUNT_REFUSED with the device's own text", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({
        status: 403,
        json: { valid: false, error: "Your account was disabled by an admin", code: "ACCOUNT_OFF" },
      }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw", username: "alice" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData())).toEqual({ code: "ACCOUNT_REFUSED", error: "remote-mac: Your account was disabled by an admin" })
    expect(mockedAddDevice).not.toHaveBeenCalled()
  })

  it("surfaces a retryable refusal as DEVICE_REFUSED with the device's own text", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 403, json: { valid: false, error: "Only admins can sign in.", code: "PAUSED", retryable: true } }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw", username: "bob" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData())).toEqual({ code: "DEVICE_REFUSED", error: "remote-mac: Only admins can sign in." })
    expect(mockedAddDevice).not.toHaveBeenCalled()
  })

  it("names the device by the name the caller gave it and bounds the device's text", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 403, json: { valid: false, error: `  ${"x".repeat(1000)}`, code: "PAUSED", retryable: true } }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw", username: "bob", name: "Studio" })

    const { error } = JSON.parse(res._getData()) as { error: string }
    expect(error).toBe(`Studio: ${"x".repeat(299)}…`)
  })

  it("names the device by its stored name when a PATCH re-verify is refused", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 403, json: { valid: false, error: "Only admins can sign in.", code: "PAUSED", retryable: true } }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { password: "new-pw" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData())).toEqual({ code: "DEVICE_REFUSED", error: "mac: Only admins can sign in." })
  })

  it("falls back to its own text when a refusal carries none", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))
      .mockResolvedValueOnce(fakeResponse({ status: 403, json: { valid: false, code: "ACCOUNT_OFF" } }))

    const { res } = await drive("POST", "/", { host: "10.0.0.2", password: "pw", username: "alice" })

    expect(JSON.parse(res._getData())).toEqual({ code: "ACCOUNT_REFUSED", error: "The device refused that account." })
  })

  it("re-verifies with the stored password and invalidates only after committing a username change", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // re-probe
      .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", username: "alice", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { username: "Bob " })

    expect(res._getStatus()).toBe(200)
    expect(mockedInvalidateDeviceToken).toHaveBeenCalledWith("dev_1")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledWith("dev_1")
    const [, verifyInit] = fetchFn.mock.calls[1]
    expect((verifyInit as RequestInit).headers).toMatchObject({ authorization: "Bearer bob:pw" })
    expect(mockedUpdateDeviceIfConnectionMatches).toHaveBeenCalledWith(
      "dev_1",
      expect.objectContaining({ username: "alice", password: "pw" }),
      expect.objectContaining({ username: "bob" }),
    )
    expect(mockedUpdateDeviceIfConnectionMatches.mock.invocationCallOrder[0])
      .toBeLessThan(mockedInvalidateDeviceToken.mock.invocationCallOrder[0])
    expect(JSON.parse(res._getData()).device.username).toBe("bob")
  })

  it("rejects a POST username without a password before probing", async () => {
    const fetchFn = mockFetch()

    const { res } = await drive("POST", "/", { host: "10.0.0.2", username: "alice" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("USERNAME_REQUIRES_PASSWORD")
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedAddDevice).not.toHaveBeenCalled()
  })

  it("rejects a POST username on a tunnel add (allowLocalTunnel without password)", async () => {
    const fetchFn = mockFetch()

    const { res } = await drive("POST", "/", { host: "127.0.0.1", username: "alice", allowLocalTunnel: true })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("USERNAME_REQUIRES_PASSWORD")
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedAddDevice).not.toHaveBeenCalled()
  })

  it("rejects a PATCH username on an auth:none device without a password", async () => {
    const fetchFn = mockFetch()
    mockedGetDevice.mockReturnValue({
      id: "dev_t", name: "tunnel", host: "127.0.0.1", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_t", { username: "alice" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("USERNAME_REQUIRES_PASSWORD")
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedUpdateDevice).not.toHaveBeenCalled()
    expect(mockedUpdateDeviceIfConnectionMatches).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
  })

  it("upgrades an auth:none device when a PATCH carries username and password", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // re-probe
      .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
    mockedGetDevice.mockReturnValue({
      id: "dev_t", name: "tunnel", host: "127.0.0.1", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_t", { username: "alice", password: "pw" })

    expect(res._getStatus()).toBe(200)
    const [, verifyInit] = fetchFn.mock.calls[1]
    expect((verifyInit as RequestInit).headers).toMatchObject({ authorization: "Bearer alice:pw" })
    expect(mockedUpdateDeviceIfConnectionMatches).toHaveBeenCalledWith(
      "dev_t",
      expect.objectContaining({ auth: "none" }),
      expect.objectContaining({ username: "alice", password: "pw", auth: "password" }),
    )
  })

  it.each([["an empty string", ""], ["null", null]])(
    "detaches the username when the patch sends %s",
    async (_label, value) => {
      const fetchFn = mockFetch()
      fetchFn
        .mockResolvedValueOnce(fakeResponse({ json: helloOk }))                       // re-probe
        .mockResolvedValueOnce(fakeResponse({ json: { valid: true, token: "tok" } })) // verify
      mockedGetDevice.mockReturnValue({
        id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
        auth: "password", password: "pw", username: "alice", addedAt: 1,
      } as never)

      const { res } = await drive("PATCH", "/dev_1", { username: value })

      expect(res._getStatus()).toBe(200)
      // Dropping a credential is a sensitive change: the cached token must go,
      // and the password alone has to still authenticate.
      expect(mockedInvalidateDeviceToken).toHaveBeenCalledWith("dev_1")
      const [, verifyInit] = fetchFn.mock.calls[1]
      expect((verifyInit as RequestInit).headers).toMatchObject({ authorization: "Bearer pw" })
      expect(mockedUpdateDeviceIfConnectionMatches).toHaveBeenCalledWith(
        "dev_1",
        expect.objectContaining({ username: "alice" }),
        expect.objectContaining({ username: null }),
      )
      expect(JSON.parse(res._getData()).device.username).toBeUndefined()
    },
  )

  it("leaves an already-username-less device alone when the patch clears it", async () => {
    const fetchFn = mockFetch()
    mockedGetDevice.mockReturnValue({
      id: "dev_t", name: "tunnel", host: "127.0.0.1", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_t", { username: "", name: "renamed" })

    expect(res._getStatus()).toBe(200)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceConnections).not.toHaveBeenCalled()
  })

  it("treats an unchanged username as a non-sensitive patch", async () => {
    const fetchFn = mockFetch()
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", username: "alice", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { username: "alice", name: "renamed" })

    expect(res._getStatus()).toBe(200)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
    expect(mockedUpdateDevice).toHaveBeenCalledWith("dev_1", expect.objectContaining({ name: "renamed" }))
  })
})

// ── PATCH /api/hub/devices/:id ──────────────────────────────────────────────

describe("PATCH /api/hub/devices/:id", () => {
  it("404s for an unknown device", async () => {
    mockedGetDevice.mockReturnValue(undefined)
    const { res } = await drive("PATCH", "/dev_missing", { name: "x" })
    expect(res._getStatus()).toBe(404)
    expect(JSON.parse(res._getData()).code).toBe("UNKNOWN_DEVICE")
  })

  it("renames without re-probing or invalidating the token", async () => {
    const fetchFn = mockFetch()
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "old", host: "10.0.0.2", port: 19384, auth: "password", password: "pw", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { name: "new" })

    expect(res._getStatus()).toBe(200)
    expect(JSON.parse(res._getData()).device.name).toBe("new")
    expect(JSON.parse(res._getData()).device.password).toBeUndefined()
    expect(mockedUpdateDevice).toHaveBeenCalledWith("dev_1", expect.objectContaining({ name: "new" }))
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
  })

  it("re-probes and invalidates the token on a host change", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { host: "10.0.0.9" })

    expect(res._getStatus()).toBe(200)
    expect(mockedInvalidateDeviceToken).toHaveBeenCalledWith("dev_1")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledWith("dev_1")
    expect(mockedValidateDeviceHost).toHaveBeenCalledWith("10.0.0.9", true)
    expect(fetchFn).toHaveBeenCalledWith("http://10.0.0.9:19384/api/hello", expect.anything())
    expect(mockedUpdateDeviceIfConnectionMatches).toHaveBeenCalledWith(
      "dev_1",
      expect.objectContaining({ host: "10.0.0.2" }),
      expect.objectContaining({ host: "10.0.0.9" }),
    )
  })

  it("rejects a concurrently verified credential patch instead of committing an unverified combination", async () => {
    const initial = {
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password" as const, password: "old-password", username: "alice", addedAt: 1,
      connectionRevision: 0,
    }
    mockedGetDevice.mockReturnValue(initial)
    let current = { ...initial }
    mockedUpdateDeviceIfConnectionMatches.mockImplementation(async (_id, expected, patch) => {
      const matches = ["host", "port", "tls", "auth", "password", "username", "connectionRevision"]
        .every((field) => current[field as keyof typeof current] === expected[field as keyof typeof expected])
      if (!matches) return { status: "conflict" }
      current = {
        ...current,
        ...patch,
        connectionRevision: current.connectionRevision + 1,
        username: patch.username === null ? undefined : (patch.username ?? current.username),
      } as typeof current
      return { status: "updated", device: current }
    })

    let finishUsernameVerify!: (response: ReturnType<typeof fakeResponse>) => void
    let finishPasswordVerify!: (response: ReturnType<typeof fakeResponse>) => void
    const fetchFn = mockFetch()
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/hello")) return fakeResponse({ json: helloOk })
      const authorization = (init?.headers as Record<string, string>)?.authorization
      return new Promise((resolve) => {
        if (authorization === "Bearer bob:old-password") finishUsernameVerify = resolve
        else if (authorization === "Bearer alice:new-password") finishPasswordVerify = resolve
      })
    })

    const usernamePatch = drive("PATCH", "/dev_1", { username: "bob" })
    const passwordPatch = drive("PATCH", "/dev_1", { password: "new-password" })
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(4))

    finishPasswordVerify(fakeResponse({ json: { valid: true, token: "new-token" } }))
    const passwordResult = await passwordPatch
    expect(passwordResult.res._getStatus()).toBe(200)

    finishUsernameVerify(fakeResponse({ json: { valid: true, token: "bob-token" } }))
    const usernameResult = await usernamePatch
    expect(usernameResult.res._getStatus()).toBe(409)
    expect(JSON.parse(usernameResult.res._getData()).code).toBe("DEVICE_CHANGED")
    expect(current.username).toBe("alice")
    expect(current.password).toBe("new-password")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledTimes(1)
  })

  it("returns 404 when deletion wins while a sensitive patch is being verified", async () => {
    const initial = {
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password" as const, password: "old-password", username: "alice", addedAt: 1,
    }
    mockedGetDevice.mockReturnValue(initial)
    let removed = false
    mockedRemoveDevice.mockImplementation(async () => {
      removed = true
      return true
    })
    mockedUpdateDeviceIfConnectionMatches.mockImplementation(async () =>
      removed ? { status: "missing" } : { status: "updated", device: initial })
    let finishVerify!: (response: ReturnType<typeof fakeResponse>) => void
    const fetchFn = mockFetch()
    fetchFn.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/hello")) return fakeResponse({ json: helloOk })
      return new Promise((resolve) => { finishVerify = resolve })
    })

    const patch = drive("PATCH", "/dev_1", { username: "bob" })
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2))
    const deletion = await drive("DELETE", "/dev_1")
    expect(deletion.res._getStatus()).toBe(200)

    finishVerify(fakeResponse({ json: { valid: true, token: "bob-token" } }))
    const patchResult = await patch
    expect(patchResult.res._getStatus()).toBe(404)
    expect(JSON.parse(patchResult.res._getData()).code).toBe("UNKNOWN_DEVICE")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledTimes(1)
  })

  it("re-probes over https and patches tls on a tls change", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "cogpit.example.com", port: 443, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { tls: true })

    expect(res._getStatus()).toBe(200)
    expect(mockedInvalidateDeviceToken).toHaveBeenCalledWith("dev_1")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledWith("dev_1")
    expect(fetchFn).toHaveBeenCalledWith("https://cogpit.example.com:443/api/hello", expect.anything())
    expect(mockedUpdateDeviceIfConnectionMatches).toHaveBeenCalledWith(
      "dev_1",
      expect.not.objectContaining({ tls: expect.anything() }),
      expect.objectContaining({ tls: true }),
    )
  })

  it("surfaces a bad password when re-verifying on password change", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: helloOk }))              // re-probe
      .mockResolvedValueOnce(fakeResponse({ status: 401, json: { valid: false } })) // verify
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", password: "old", addedAt: 1,
    } as never)

    const { res } = await drive("PATCH", "/dev_1", { password: "wrong" })

    expect(res._getStatus()).toBe(400)
    expect(JSON.parse(res._getData()).code).toBe("BAD_PASSWORD")
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
    expect(mockedUpdateDevice).not.toHaveBeenCalled()
    expect(mockedUpdateDeviceIfConnectionMatches).not.toHaveBeenCalled()
  })
})

// ── DELETE /api/hub/devices/:id ─────────────────────────────────────────────

describe("DELETE /api/hub/devices/:id", () => {
  it("404s for an unknown device", async () => {
    mockedGetDevice.mockReturnValue(undefined)
    const { res } = await drive("DELETE", "/dev_missing")
    expect(res._getStatus()).toBe(404)
    expect(mockedRemoveDevice).not.toHaveBeenCalled()
  })

  it("removes the device and invalidates its token", async () => {
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", addedAt: 1,
    } as never)
    mockedRemoveDevice.mockResolvedValue(true)

    const { res } = await drive("DELETE", "/dev_1")

    expect(res._getStatus()).toBe(200)
    expect(JSON.parse(res._getData()).success).toBe(true)
    expect(mockedRemoveDevice).toHaveBeenCalledWith("dev_1")
    expect(mockedInvalidateDeviceToken).toHaveBeenCalledWith("dev_1")
    expect(mockedInvalidateDeviceConnections).toHaveBeenCalledWith("dev_1")
  })

  it("returns 404 without invalidation when a concurrent delete wins", async () => {
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", addedAt: 1,
    } as never)
    mockedRemoveDevice.mockResolvedValue(false)

    const { res } = await drive("DELETE", "/dev_1")

    expect(res._getStatus()).toBe(404)
    expect(JSON.parse(res._getData()).code).toBe("UNKNOWN_DEVICE")
    expect(mockedInvalidateDeviceToken).not.toHaveBeenCalled()
    expect(mockedInvalidateDeviceConnections).not.toHaveBeenCalled()
  })
})

describe("PUT /api/hub/devices/order", () => {
  it("persists the order and returns the new list", async () => {
    const reordered = [{ id: "dev_2" }, { id: "dev_1" }]
    mockedReorderDevices.mockResolvedValue(reordered as never)

    const { res } = await drive("PUT", "/order", { ids: ["dev_2", "dev_1"] })

    expect(res._getStatus()).toBe(200)
    expect(mockedReorderDevices).toHaveBeenCalledWith(["dev_2", "dev_1"])
    expect(JSON.parse(res._getData()).devices).toEqual(reordered)
  })

  it("rejects a body without a string id array", async () => {
    const { res } = await drive("PUT", "/order", { ids: [1, 2] })

    expect(res._getStatus()).toBe(400)
    expect(mockedReorderDevices).not.toHaveBeenCalled()
  })

  it("hands a persistence failure back to the router instead of leaving the request hanging", async () => {
    const failure = new Error("disk full")
    mockedReorderDevices.mockRejectedValue(failure)
    const { req, res, next, sendBody } = createMockReqRes("PUT", "/order", { ids: ["dev_1"] })

    const pending = getHandler()(req as never, res as never, next)
    sendBody()

    await expect(pending).rejects.toBe(failure)
  })

  it("requires the client header like every other mutation", async () => {
    const { res } = await drive("PUT", "/order", { ids: [] }, {})

    expect(res._getStatus()).toBe(403)
  })
})

// ── POST /api/hub/devices/:id/test ──────────────────────────────────────────

describe("POST /api/hub/devices/:id/test", () => {
  it("404s for an unknown device", async () => {
    mockedGetDevice.mockReturnValue(undefined)
    const { res } = await drive("POST", "/dev_missing/test")
    expect(res._getStatus()).toBe(404)
  })

  it("reports ok when reachable and the token mints", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", password: "pw", addedAt: 1,
    } as never)
    mockedGetDeviceToken.mockResolvedValue("tok")

    const { res } = await drive("POST", "/dev_1/test")

    const body = JSON.parse(res._getData())
    expect(body).toMatchObject({ ok: true, reachable: true, authState: "ok" })
    expect(mockedSetDeviceRuntime).toHaveBeenCalledWith("dev_1", expect.objectContaining({ authState: "ok" }))
  })

  it("re-probes and mints from the current device when credentials change during the probe", async () => {
    const fetchFn = mockFetch()
    fetchFn
      .mockResolvedValueOnce(fakeResponse({ json: { ...helloOk, name: "old" } }))
      .mockResolvedValueOnce(fakeResponse({ json: { ...helloOk, name: "new" } }))
    const oldDevice = {
      id: "dev_1", name: "old", host: "old.example.com", port: 19384,
      auth: "password", password: "old-pw", username: "old-user", addedAt: 1,
    } as const
    const newDevice = {
      ...oldDevice,
      name: "new",
      host: "new.example.com",
      port: 443,
      tls: true,
      password: "new-pw",
      username: "new-user",
    } as const
    mockedGetDevice.mockReturnValueOnce(oldDevice).mockReturnValue(newDevice)
    mockedGetDeviceToken.mockResolvedValue("tok")

    const { res } = await drive("POST", "/dev_1/test")

    expect(res._getStatus()).toBe(200)
    expect(fetchFn).toHaveBeenNthCalledWith(1, "http://old.example.com:19384/api/hello", expect.anything())
    expect(fetchFn).toHaveBeenNthCalledWith(2, "https://new.example.com:443/api/hello", expect.anything())
    expect(mockedGetDeviceToken).toHaveBeenCalledTimes(1)
    expect(mockedGetDeviceToken).toHaveBeenCalledWith(newDevice)
    expect(JSON.parse(res._getData()).hello.name).toBe("new")
  })

  it("reports bad-password when the token mint throws DeviceAuthError", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", password: "pw", addedAt: 1,
    } as never)
    mockedGetDeviceToken.mockRejectedValue(new DeviceAuthError("dev_1", "bad"))

    const { res } = await drive("POST", "/dev_1/test")

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, authState: "bad-password", code: "BAD_PASSWORD" })
    expect(mockedSetDeviceRuntime).toHaveBeenCalledWith("dev_1", expect.objectContaining({ authState: "bad-password" }))
  })

  it("reports a retryable refusal as reachable, with the device's text, without blaming the stored password", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384,
      auth: "password", password: "pw", username: "bob", addedAt: 1,
    } as never)
    mockedGetDeviceToken.mockRejectedValue(new DeviceRefusedError("dev_1", "Only admins can sign in."))

    const { res } = await drive("POST", "/dev_1/test")

    expect(JSON.parse(res._getData())).toEqual({
      ok: false,
      reachable: true,
      authState: "unknown",
      code: "DEVICE_REFUSED",
      error: "Only admins can sign in.",
    })
    expect(mockedSetDeviceRuntime).toHaveBeenCalledWith("dev_1", expect.objectContaining({ authState: "unknown" }))
    expect(mockedSetDeviceRuntime).not.toHaveBeenCalledWith("dev_1", expect.objectContaining({ authState: "bad-password" }))
  })

  it("reports unreachable when the probe fails", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockRejectedValueOnce(new Error("down"))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", password: "pw", addedAt: 1,
    } as never)

    const { res } = await drive("POST", "/dev_1/test")

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, reachable: false, code: "UNREACHABLE" })
    expect(mockedGetDeviceToken).not.toHaveBeenCalled()
  })

  it("reports unreachable when the token mint throws DeviceUnreachableError", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "password", password: "pw", addedAt: 1,
    } as never)
    mockedGetDeviceToken.mockRejectedValue(new DeviceUnreachableError("dev_1", "down"))

    const { res } = await drive("POST", "/dev_1/test")

    expect(JSON.parse(res._getData())).toMatchObject({ ok: false, reachable: false, authState: "unknown" })
  })

  it("tests a tls device over https", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_tls", name: "mac", host: "cogpit.example.com", port: 443, tls: true,
      auth: "password", password: "pw", addedAt: 1,
    } as never)
    mockedGetDeviceToken.mockResolvedValue("tok")

    const { res } = await drive("POST", "/dev_tls/test")

    expect(JSON.parse(res._getData())).toMatchObject({ ok: true, reachable: true })
    expect(fetchFn).toHaveBeenCalledWith("https://cogpit.example.com:443/api/hello", expect.anything())
  })

  it("skips the token mint for auth:none tunnel devices", async () => {
    const fetchFn = mockFetch()
    fetchFn.mockResolvedValueOnce(fakeResponse({ json: helloOk }))
    mockedGetDevice.mockReturnValue({
      id: "dev_t", name: "mac", host: "127.0.0.1", port: 19384, auth: "none", addedAt: 1,
    } as never)

    const { res } = await drive("POST", "/dev_t/test")

    expect(JSON.parse(res._getData())).toMatchObject({ ok: true, authState: "ok" })
    expect(mockedGetDeviceToken).not.toHaveBeenCalled()
  })
})

// ── CSRF client-header guard ─────────────────────────────────────────────────

describe("X-Cogpit-Client CSRF guard", () => {
  it("rejects a mutation without the client header (403, never dispatches)", async () => {
    const fetchFn = mockFetch()

    const { res } = await drive("POST", "/probe", { host: "10.0.0.2" }, {})

    expect(res._getStatus()).toBe(403)
    expect(JSON.parse(res._getData()).code).toBe("MISSING_CLIENT_HEADER")
    // The guard runs before any handler, so nothing is probed or validated.
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mockedValidateDeviceHost).not.toHaveBeenCalled()
  })

  it("rejects a PATCH without the client header (403)", async () => {
    const { res } = await drive("PATCH", "/dev_1", { name: "x" }, {})
    expect(res._getStatus()).toBe(403)
    expect(JSON.parse(res._getData()).code).toBe("MISSING_CLIENT_HEADER")
    expect(mockedGetDevice).not.toHaveBeenCalled()
  })

  it("rejects a DELETE without the client header (403)", async () => {
    const { res } = await drive("DELETE", "/dev_1", undefined, {})
    expect(res._getStatus()).toBe(403)
    expect(JSON.parse(res._getData()).code).toBe("MISSING_CLIENT_HEADER")
    expect(mockedRemoveDevice).not.toHaveBeenCalled()
  })

  it("allows a GET without the client header (read-only is not state-changing)", () => {
    mockedListDevices.mockReturnValue([] as never)
    const handler = getHandler()
    const { req, res, next } = createMockReqRes("GET", "/", undefined, {})
    handler(req as never, res as never, next)
    expect(res._getStatus()).toBe(200)
    expect(JSON.parse(res._getData())).toEqual({ devices: [] })
    expect(next).not.toHaveBeenCalled()
  })
})

// ── dispatch ────────────────────────────────────────────────────────────────

describe("route dispatch", () => {
  it("calls next for an unsupported method on an item", async () => {
    mockedGetDevice.mockReturnValue({
      id: "dev_1", name: "mac", host: "10.0.0.2", port: 19384, auth: "none", addedAt: 1,
    } as never)
    const handler = getHandler()
    const { req, res, next } = createMockReqRes("GET", "/dev_1")
    handler(req as never, res as never, next)
    expect(next).toHaveBeenCalled()
  })
})
