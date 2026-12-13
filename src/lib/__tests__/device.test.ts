import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  LOCAL_DEVICE_ID,
  getActiveDeviceId,
  isRemoteDeviceActive,
  devicePrefix,
  withBase,
  deviceScopedKey,
  setActiveIdentity,
  getActiveIdentity,
  getActiveDeviceScope,
  getDeviceConnectionRevision,
  recordDeviceConnectionRevision,
  __resetDeviceRevisionsForTest,
  __resetIdentityForTest,
  saveLastPath,
  switchDevice,
  commitDeviceSwitch,
  setDeviceSwitchTransition,
  pinActiveDevice,
  deviceLink,
} from "@/lib/device"

function setPath(pathname: string) {
  Object.defineProperty(window, "location", {
    value: { pathname },
    writable: true,
    configurable: true,
  })
}

describe("device", () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
    setPath("/")
    __resetDeviceRevisionsForTest()
  })

  // ── getActiveDeviceId ─────────────────────────────────────────────────

  describe("getActiveDeviceId", () => {
    it("returns local for the root path", () => {
      setPath("/")
      expect(getActiveDeviceId()).toBe(LOCAL_DEVICE_ID)
    })

    it("parses the id from /d/<id>", () => {
      setPath("/d/dev_abc123")
      expect(getActiveDeviceId()).toBe("dev_abc123")
    })

    it("parses the id from /d/<id>/<dir>/<session>", () => {
      setPath("/d/dev_abc123/-Users-foo/sess-1")
      expect(getActiveDeviceId()).toBe("dev_abc123")
    })

    it("handles the trailing slash form /d/<id>/", () => {
      setPath("/d/dev_x/")
      expect(getActiveDeviceId()).toBe("dev_x")
    })

    it("treats a claude dirName path as local (dirNames start with '-', no collision)", () => {
      setPath("/-Users-gentritbiba-agent-window")
      expect(getActiveDeviceId()).toBe(LOCAL_DEVICE_ID)
    })

    it("treats a codex dirName path as local", () => {
      setPath("/codex__Users-foo/sess")
      expect(getActiveDeviceId()).toBe(LOCAL_DEVICE_ID)
    })
  })

  // ── isRemoteDeviceActive / devicePrefix ───────────────────────────────

  describe("isRemoteDeviceActive", () => {
    it("is false on the local device", () => {
      setPath("/-Users-foo/sess")
      expect(isRemoteDeviceActive()).toBe(false)
    })

    it("is true on a remote device", () => {
      setPath("/d/dev_x/")
      expect(isRemoteDeviceActive()).toBe(true)
    })
  })

  describe("devicePrefix", () => {
    it("is empty for the local device", () => {
      setPath("/")
      expect(devicePrefix()).toBe("")
    })

    it("is /hub/<id> for a remote device", () => {
      setPath("/d/dev_x/")
      expect(devicePrefix()).toBe("/hub/dev_x")
    })
  })

  // ── withBase ──────────────────────────────────────────────────────────

  describe("withBase", () => {
    it("is a no-op on the local device", () => {
      setPath("/")
      expect(withBase("/api/foo")).toBe("/api/foo")
      expect(withBase("/__pty")).toBe("/__pty")
      expect(withBase("/__browser?session=work")).toBe("/__browser?session=work")
      expect(withBase("/__screen")).toBe("/__screen")
      expect(withBase("/api/hub/devices")).toBe("/api/hub/devices")
    })

    describe("on a remote device", () => {
      beforeEach(() => setPath("/d/dev_x/"))

      it("prefixes /api/* URLs", () => {
        expect(withBase("/api/foo")).toBe("/hub/dev_x/api/foo")
      })

      it("prefixes /__pty URLs", () => {
        expect(withBase("/__pty")).toBe("/hub/dev_x/__pty")
      })

      it("prefixes /__browser URLs, query string included", () => {
        expect(withBase("/__browser?session=work")).toBe("/hub/dev_x/__browser?session=work")
      })

      it("prefixes /__screen URLs, query string included", () => {
        expect(withBase("/__screen?display=1")).toBe("/hub/dev_x/__screen?display=1")
      })

      it("keeps /__screen local when the local device is named", () => {
        expect(withBase("/__screen", "local")).toBe("/__screen")
      })

      it("never prefixes /api/hub/* (hub-scoped)", () => {
        expect(withBase("/api/hub/devices")).toBe("/api/hub/devices")
      })

      it("never prefixes /api/auth/* (hub-scoped)", () => {
        expect(withBase("/api/auth/verify")).toBe("/api/auth/verify")
      })

      it("leaves non-api, non-transport strings untouched", () => {
        expect(withBase("/something")).toBe("/something")
        expect(withBase("relative/path")).toBe("relative/path")
        expect(withBase("https://example.com/api/x")).toBe("https://example.com/api/x")
      })
    })
  })

  describe("withBase for a named device", () => {
    it("routes to the device it names, whichever is active", () => {
      setPath("/d/dev_x/")
      expect(withBase("/api/connections", "dev_y")).toBe("/hub/dev_y/api/connections")
      expect(withBase("/api/connections", LOCAL_DEVICE_ID)).toBe("/api/connections")
    })
  })

  describe("pinActiveDevice", () => {
    afterEach(() => __resetIdentityForTest())

    it("stays current until the machine, its connection or the signed-in account changes", () => {
      setPath("/d/dev_x/")
      recordDeviceConnectionRevision("dev_x", 1)
      const pin = pinActiveDevice()
      expect(pin).toMatchObject({ deviceId: "dev_x", revision: 1, account: null })
      expect(pin.current()).toBe(true)

      setPath("/")
      expect(pin.current()).toBe(false)
      setPath("/d/dev_x/")
      expect(pin.current()).toBe(true)

      recordDeviceConnectionRevision("dev_x", 2)
      expect(pin.current()).toBe(false)

      setActiveIdentity("u_alice")
      const again = pinActiveDevice()
      expect(again.account).toBe("u_alice")
      setActiveIdentity("u_bob")
      expect(again.current()).toBe(false)
    })
  })

  describe("deviceLink", () => {
    it("opens a device's root-relative links on it: its API through the hub, its app under its path", () => {
      expect(deviceLink("/api/connections/start/tok", "dev_x")).toBe("/hub/dev_x/api/connections/start/tok")
      expect(deviceLink("/#connections", "dev_x")).toBe("/d/dev_x/#connections")
    })

    it("leaves absolute links, protocol-relative ones and the local device's as they are", () => {
      expect(deviceLink("https://app.clickup.com/oauth", "dev_x")).toBe("https://app.clickup.com/oauth")
      expect(deviceLink("//evil.example/x", "dev_x")).toBe("//evil.example/x")
      expect(deviceLink("/api/connections/start/tok", LOCAL_DEVICE_ID)).toBe("/api/connections/start/tok")
    })
  })

  // ── deviceScopedKey ───────────────────────────────────────────────────

  describe("deviceScopedKey", () => {
    afterEach(() => __resetIdentityForTest())

    it("returns the bare key on the local device", () => {
      setPath("/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions")
    })

    it("suffixes the key with the device id on a remote device", () => {
      setPath("/d/dev_x/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions::dev_x")
    })

    it("scopes to a named device, whichever one is active", () => {
      setPath("/d/dev_x/")
      expect(deviceScopedKey("cogpit:permissions", LOCAL_DEVICE_ID)).toBe("cogpit:permissions")
      recordDeviceConnectionRevision("dev_y", 3)
      expect(deviceScopedKey("cogpit:permissions", "dev_y")).toBe("cogpit:permissions::dev_y@3")
      __resetDeviceRevisionsForTest()
    })

    it("stays byte-identical to the legacy shapes when no identity is set", () => {
      setActiveIdentity(null)
      setPath("/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions")
      setPath("/d/dev_x/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions::dev_x")
    })

    it("scopes keys to device and user when a team identity is active", () => {
      setActiveIdentity("u_1")
      setPath("/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions::local::u_1")
      setPath("/d/dev_x/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions::dev_x::u_1")
    })

    it("adds the server connection revision only after a sensitive update", () => {
      setPath("/d/dev_x/")
      expect(getActiveDeviceScope()).toBe("dev_x")
      expect(getDeviceConnectionRevision("dev_x")).toBe(0)

      recordDeviceConnectionRevision("dev_x", 2)

      expect(getActiveDeviceScope()).toBe("dev_x@2")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions::dev_x@2")
    })

    it("ignores duplicate or older revisions", () => {
      const handler = vi.fn()
      window.addEventListener("cogpit-device-scope-changed", handler)
      recordDeviceConnectionRevision("dev_x", 3)
      recordDeviceConnectionRevision("dev_x", 3)
      recordDeviceConnectionRevision("dev_x", 2)

      expect(getDeviceConnectionRevision("dev_x")).toBe(3)
      expect(handler).toHaveBeenCalledOnce()
      window.removeEventListener("cogpit-device-scope-changed", handler)
    })

    it("returns to the bare key when the identity is cleared", () => {
      setActiveIdentity("u_1")
      setActiveIdentity(null)
      setPath("/")
      expect(deviceScopedKey("cogpit:permissions")).toBe("cogpit:permissions")
    })
  })

  // ── setActiveIdentity ─────────────────────────────────────────────────

  describe("setActiveIdentity", () => {
    afterEach(() => {
      __resetIdentityForTest()
      localStorage.clear()
    })

    it("exposes the active identity through getActiveIdentity", () => {
      expect(getActiveIdentity()).toBeNull()
      setActiveIdentity("u_1")
      expect(getActiveIdentity()).toBe("u_1")
    })

    it("dispatches cogpit-identity-changed when the identity actually changes", () => {
      const handler = vi.fn()
      window.addEventListener("cogpit-identity-changed", handler)

      setActiveIdentity("u_1")
      expect(handler).toHaveBeenCalledOnce()
      setActiveIdentity(null)
      expect(handler).toHaveBeenCalledTimes(2)

      window.removeEventListener("cogpit-identity-changed", handler)
    })

    it("stays silent when the identity is unchanged (personal never remounts)", () => {
      const handler = vi.fn()
      window.addEventListener("cogpit-identity-changed", handler)

      setActiveIdentity(null)
      setActiveIdentity(null)
      expect(handler).not.toHaveBeenCalled()
      // The post-remount useMe re-resolve reports the same user — no loop.
      setActiveIdentity("u_1")
      setActiveIdentity("u_1")
      expect(handler).toHaveBeenCalledOnce()

      window.removeEventListener("cogpit-identity-changed", handler)
    })

    it("reads a scoped write back after a simulated reload once the same identity resolves", () => {
      setPath("/")
      setActiveIdentity("u_1")
      localStorage.setItem(deviceScopedKey("cogpit:pref"), "written")

      // Simulated reload: the module cell resets, then /api/me resolves the
      // same user again — reads must land on the identical scoped key.
      __resetIdentityForTest()
      expect(deviceScopedKey("cogpit:pref")).toBe("cogpit:pref")
      setActiveIdentity("u_1")
      expect(localStorage.getItem(deviceScopedKey("cogpit:pref"))).toBe("written")
    })
  })

  // ── saveLastPath / switchDevice ───────────────────────────────────────

  describe("saveLastPath", () => {
    it("writes the last path to sessionStorage keyed by device", () => {
      saveLastPath("dev_x", "/d/dev_x/-Users-foo/sess-1")
      expect(sessionStorage.getItem("cogpit-last-path::dev_x")).toBe(
        "/d/dev_x/-Users-foo/sess-1",
      )
    })
  })

  describe("switchDevice", () => {
    it("pushes /d/<id>/ and dispatches the change event for a remote device with no saved path", () => {
      const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {})
      const handler = vi.fn()
      window.addEventListener("cogpit-device-changed", handler)

      switchDevice("dev_x")

      expect(pushSpy).toHaveBeenCalledWith(null, "", "/d/dev_x/")
      expect(handler).toHaveBeenCalledOnce()

      window.removeEventListener("cogpit-device-changed", handler)
    })

    it("pushes / for the local device with no saved path", () => {
      const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {})
      switchDevice(LOCAL_DEVICE_ID)
      expect(pushSpy).toHaveBeenCalledWith(null, "", "/")
    })

    it("hands an explicit switch to the transition DeviceRoot installs, which commits it", () => {
      const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {})
      const transition = vi.fn()
      setDeviceSwitchTransition(transition)

      switchDevice("dev_x")
      expect(transition).toHaveBeenCalledWith("dev_x")
      expect(pushSpy).not.toHaveBeenCalled()

      commitDeviceSwitch("dev_x")
      expect(pushSpy).toHaveBeenCalledWith(null, "", "/d/dev_x/")
      setDeviceSwitchTransition(null)
    })

    it("restores the saved last path when present", () => {
      sessionStorage.setItem("cogpit-last-path::dev_x", "/d/dev_x/-Users-foo/sess-1")
      const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {})

      switchDevice("dev_x")

      expect(pushSpy).toHaveBeenCalledWith(null, "", "/d/dev_x/-Users-foo/sess-1")
    })
  })
})
