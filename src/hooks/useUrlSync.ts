import { useEffect, useRef, useCallback, useState, type Dispatch } from "react"
import type { SessionShellState, SessionAction } from "./useSessionState"
import type { LoadedSession, SessionController } from "@/lib/sessionLoader"
import { devicePathPrefix, getActiveDeviceId, saveLastPath } from "@/lib/device"
import { useDeviceId, useInDevicePane } from "@/contexts/DevicePaneContext"
import { authFetch } from "@/lib/auth"
import { previewSessionIdFromPath } from "@/lib/previewMode"
import { fileNameFromUrlId } from "@/lib/agents"
import { sessionPath } from "@/lib/revealSession"

interface UseUrlSyncOpts {
  state: SessionShellState
  dispatch: Dispatch<SessionAction>
  isMobile: boolean
  resetTurnCount: (count: number) => void
  scrollToBottomInstant: () => void
  sessions: SessionController
}

// ── URL scheme ──────────────────────────────────────────────────────────────
//   /                          → home (projects list)
//   /{dirName}                 → project sessions list
//   /{dirName}/{sessionId}     → viewing a specific session
//   /preview/{sessionId}       → local session-only preview
//
// A remote device carries a leading "/d/:deviceId" segment in front of any of
// the above (e.g. "/d/dev_x/-Users-foo/sess"). Device identity itself is owned
// by DeviceRoot; this hook simply strips the prefix before parsing and prepends
// it when emitting. Unprefixed paths always mean the local device. "d" can never
// collide with a real dirName (claude dirNames start with "-", codex with
// "codex__").

interface ParsedUrl {
  type: "home" | "session" | "project" | "preview"
  dirName?: string
  /** sessionId (UUID) — we append .jsonl to get the fileName for the API */
  sessionId?: string
  normalizeHome?: boolean
}

/** The home path for the active device: "/" local, "/d/<id>/" remote. */
function deviceHomePath(): string {
  const prefix = devicePathPrefix()
  return prefix ? `${prefix}/` : "/"
}

/**
 * Strip a leading "/d/<id>" device segment, returning the remainder for the
 * existing scheme to parse. Non-prefixed paths pass through unchanged.
 */
function stripDevicePrefix(pathname: string): string {
  const match = /^\/d\/[^/]+(\/.*)?$/.exec(pathname)
  return match ? match[1] || "/" : pathname
}

function fileNameFromSessionId(dirName: string, sessionId: string): string {
  return fileNameFromUrlId(dirName, sessionId)
}

function stateToPath(state: SessionShellState): string {
  const prefix = devicePathPrefix()
  if (state.sessionSource) return sessionPath(state.sessionSource.dirName, state.sessionSource.fileName)
  if (state.pendingDirName) {
    return `${prefix}/${encodeURIComponent(state.pendingDirName)}`
  }
  if (state.dashboardProject) {
    return `${prefix}/${encodeURIComponent(state.dashboardProject)}`
  }
  return deviceHomePath()
}

function parsePath(rawPathname: string): ParsedUrl {
  // Device identity is owned by DeviceRoot — parse the remainder of the path.
  const pathname = stripDevicePrefix(rawPathname)

  const previewSessionId = previewSessionIdFromPath(pathname)
  if (previewSessionId) {
    return { type: "preview", sessionId: previewSessionId }
  }

  if (pathname.startsWith("/team/")) {
    return { type: "home", normalizeHome: true }
  }

  // Split remaining path segments (skip empty leading segment)
  const segments = pathname.split("/").filter(Boolean)

  if (segments.length >= 2) {
    // /{dirName}/{sessionId}
    return {
      type: "session",
      dirName: decodeURIComponent(segments[0]),
      sessionId: decodeURIComponent(segments[1]),
    }
  }

  if (segments.length === 1) {
    // /{dirName}
    return {
      type: "project",
      dirName: decodeURIComponent(segments[0]),
    }
  }

  return { type: "home" }
}

export function useUrlSync({
  state,
  dispatch,
  isMobile,
  resetTurnCount,
  scrollToBottomInstant,
  sessions,
}: UseUrlSyncOpts) {
  const [previewLoadError, setPreviewLoadError] = useState<string | null>(null)
  const [openingFromUrl, setOpeningFromUrl] = useState(() => parsePath(window.location.pathname).type === "session")
  // Depth counter, not a boolean: two overlapping loads (e.g. a notification
  // click landing mid-load) must keep suppressing state→URL pushes until the
  // *last* one settles, or a stale path from the outgoing session gets pushed.
  const skipPushDepthRef = useRef(0)
  const lastPushedRef = useRef(window.location.pathname)

  const loadFromUrl = useCallback(
    async (parsed: ParsedUrl) => {
      const showSession = ({ parsed: session, source }: LoadedSession) => {
        dispatch({ type: "LOAD_SESSION", session, source, isMobile })
        resetTurnCount(session.turns.length)
        scrollToBottomInstant()
      }
      skipPushDepthRef.current++
      try {
        if (parsed.type === "preview" && parsed.sessionId) {
          const sessionId = parsed.sessionId
          setPreviewLoadError(null)
          try {
            await sessions.openSession(async (signal) => {
              const lookup = await authFetch(`/api/find-session/${encodeURIComponent(sessionId)}`, { signal, priority: "high" })
              if (!lookup.ok) {
                throw new Error(
                  lookup.status === 404
                    ? `Session ${sessionId} was not found.`
                    : `Failed to resolve session (${lookup.status}).`,
                )
              }
              const location = await lookup.json() as { dirName?: string; fileName?: string }
              if (!location.dirName || !location.fileName) {
                throw new Error("Cogpit returned an invalid session location.")
              }
              return { dirName: location.dirName, fileName: location.fileName }
            }, { reason: "url", commit: showSession })
          } catch (error) {
            dispatch({ type: "GO_HOME", isMobile })
            setPreviewLoadError(
              error instanceof Error ? error.message : "Failed to load session preview.",
            )
          }
        } else if (parsed.type === "session" && parsed.dirName && parsed.sessionId) {
          setPreviewLoadError(null)
          const fileName = fileNameFromSessionId(parsed.dirName, parsed.sessionId)
          try {
            await sessions.openSession({ dirName: parsed.dirName, fileName }, { reason: "url", commit: showSession })
          } catch {
            dispatch({ type: "GO_HOME", isMobile })
            const home = deviceHomePath()
            window.history.replaceState(null, "", home)
            lastPushedRef.current = home
            saveLastPath(getActiveDeviceId(), home)
          }
        } else if (parsed.type === "project" && parsed.dirName) {
          setPreviewLoadError(null)
          dispatch({ type: "GO_HOME", isMobile })
          dispatch({ type: "SET_DASHBOARD_PROJECT", dirName: parsed.dirName })
        } else {
          setPreviewLoadError(null)
          dispatch({ type: "GO_HOME", isMobile })
          if (parsed.normalizeHome) {
            const home = deviceHomePath()
            window.history.replaceState(null, "", home)
            lastPushedRef.current = home
            saveLastPath(getActiveDeviceId(), home)
          }
        }
      } finally {
        skipPushDepthRef.current--
        if (skipPushDepthRef.current === 0) setOpeningFromUrl(false)
      }
    },
    [dispatch, isMobile, resetTurnCount, scrollToBottomInstant, sessions]
  )

  // On mount: if URL has a path, load the corresponding session or project.
  // Once per mount, not per hook instance: an unmount suspends the session, so a
  // remount (StrictMode's in development) opens the link again.
  const loadFromUrlRef = useRef(loadFromUrl)
  loadFromUrlRef.current = loadFromUrl
  useEffect(() => {
    // Remember the entry path so switching away and back restores it (incl.
    // deep links, whose URL never changes and so would otherwise never save).
    saveLastPath(getActiveDeviceId(), window.location.pathname)

    // A machine's pane shown again at the address it left still has that
    // session on screen (useSessionController resumed it): opening it again
    // would only reset the scroll.
    if (sessions.showing() && window.location.pathname === lastPushedRef.current) return

    const parsed = parsePath(window.location.pathname)
    if (parsed.type !== "home" || parsed.normalizeHome) {
      void loadFromUrlRef.current(parsed)
    }
  }, [sessions])

  // Sync state changes → URL (pushState)
  useEffect(() => {
    if (skipPushDepthRef.current > 0) return
    // Preview owns a stable session-ID URL. Loading its resolved dirName/fileName
    // must not rewrite the address into the full Cogpit navigation scheme.
    if (previewSessionIdFromPath(stripDevicePrefix(window.location.pathname))) return

    const newPath = stateToPath(state)
    if (newPath !== lastPushedRef.current) {
      window.history.pushState(null, "", newPath)
      lastPushedRef.current = newPath
      saveLastPath(getActiveDeviceId(), newPath)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only sync URL-relevant state fields
  }, [state.sessionSource, state.pendingDirName, state.mainView, state.dashboardProject])

  // Handle browser back/forward. Back onto another machine is DeviceRoot's to
  // show; this pane only hears it before it goes to the background.
  const inPane = useInDevicePane()
  const deviceId = useDeviceId()
  const paneDeviceId = inPane ? deviceId : null
  useEffect(() => {
    const handlePopstate = () => {
      if (paneDeviceId !== null && getActiveDeviceId() !== paneDeviceId) return
      const parsed = parsePath(window.location.pathname)
      lastPushedRef.current = window.location.pathname
      saveLastPath(getActiveDeviceId(), window.location.pathname)
      loadFromUrl(parsed)
    }

    window.addEventListener("popstate", handlePopstate)
    return () => window.removeEventListener("popstate", handlePopstate)
  }, [loadFromUrl, paneDeviceId])

  return { previewLoadError, openingFromUrl }
}
