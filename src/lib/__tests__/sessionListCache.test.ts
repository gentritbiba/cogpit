import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetIdentityForTest, setActiveIdentity } from "@/lib/device"
import { rememberSignIn } from "@/lib/serverSignIn"
import {
  activeSessionsCacheKey,
  clearSessionListCache,
  evictSessionFromLists,
  flushSessionListCache,
  readCachedList,
  sessionListCacheKeys,
  writeCachedList,
} from "@/lib/sessionListCache"


function setPath(pathname: string) {
  Object.defineProperty(window, "location", {
    value: { pathname },
    writable: true,
    configurable: true,
  })
}

describe("sessionListCache", () => {
  beforeEach(() => {
    vi.useRealTimers()
    localStorage.clear()
    setPath("/")
    clearSessionListCache()
  })

  it("returns cached lists synchronously", () => {
    const sessions = [{ sessionId: "session-1", aiTitle: "Cached title" }]
    writeCachedList(sessionListCacheKeys.activeSessions, sessions)

    expect(readCachedList(sessionListCacheKeys.activeSessions)).toEqual(sessions)
  })

  it("writes storage off the change, then at most every 30 seconds, and when the page goes away", () => {
    vi.useFakeTimers()
    const stored = () => localStorage.getItem("cogpit:session-list-cache") ?? ""
    flushSessionListCache()
    vi.advanceTimersByTime(30_000)

    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "first" }])
    expect(stored()).toBe("")
    vi.advanceTimersByTime(0)
    expect(stored()).toContain("first")

    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "second" }])
    vi.advanceTimersByTime(29_000)
    expect(stored()).not.toContain("second")
    vi.advanceTimersByTime(1_000)
    expect(stored()).toContain("second")

    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "third" }])
    window.dispatchEvent(new Event("pagehide"))
    expect(stored()).toContain("third")
  })

  it("isolates cached data by active device", () => {
    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "local-project" }])

    setPath("/d/device-a/")
    expect(readCachedList(sessionListCacheKeys.projects)).toBeUndefined()
    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "remote-project" }])

    setPath("/")
    expect(readCachedList(sessionListCacheKeys.projects)).toEqual([{ dirName: "local-project" }])
  })

  it("ignores entries older than seven days", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-07-01T00:00:00Z"))
    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "old-project" }])

    vi.setSystemTime(new Date("2026-07-09T00:00:01Z"))
    expect(readCachedList(sessionListCacheKeys.projects)).toBeUndefined()
  })

  it("drops a session from every filter's list, and nothing else", () => {
    const keep = { sessionId: "kept" }
    const lost = { sessionId: "lost" }
    writeCachedList(activeSessionsCacheKey(null), [lost, keep])
    writeCachedList(activeSessionsCacheKey("narrow"), [lost])
    writeCachedList(sessionListCacheKeys.runningProcesses, [{ pid: 1, sessionId: "lost" }])
    writeCachedList(sessionListCacheKeys.projects, [{ dirName: "project-a" }])

    evictSessionFromLists("lost")

    expect(readCachedList(activeSessionsCacheKey(null))).toEqual([keep])
    expect(readCachedList(activeSessionsCacheKey("narrow"))).toEqual([])
    expect(readCachedList(sessionListCacheKeys.runningProcesses)).toEqual([])
    expect(readCachedList(sessionListCacheKeys.projects)).toEqual([{ dirName: "project-a" }])
    clearSessionListCache()
    expect(readCachedList(activeSessionsCacheKey(null))).toBeUndefined()
  })

  describe("on a server with account sign-in", () => {
    beforeEach(() => rememberSignIn("account"))
    afterEach(() => {
      rememberSignIn(null)
      __resetIdentityForTest()
    })

    it("keeps nothing until the signed-in user is known, then keeps it for that user", () => {
      writeCachedList(sessionListCacheKeys.projects, [{ dirName: "before-sign-in" }])
      expect(readCachedList(sessionListCacheKeys.projects)).toBeUndefined()
      expect(localStorage.length).toBe(0)

      setActiveIdentity("u_alice")
      writeCachedList(sessionListCacheKeys.projects, [{ dirName: "alice" }])
      expect(readCachedList(sessionListCacheKeys.projects)).toEqual([{ dirName: "alice" }])
      __resetIdentityForTest()
      expect(readCachedList(sessionListCacheKeys.projects)).toBeUndefined()
    })
  })

  it("ignores corrupt persistent data", () => {
    localStorage.setItem("cogpit:session-list-cache", "not-json")
    clearSessionListCache()
    localStorage.setItem("cogpit:session-list-cache", "not-json")

    expect(readCachedList(sessionListCacheKeys.projects)).toBeUndefined()
  })
})
