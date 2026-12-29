import type { ComposerCreated } from "@/lib/composerDraftIdentity"
import { useState, useCallback, useMemo, useRef, useEffect } from "react"
import type { SessionSource } from "@/lib/sessionSource"
import type { PermissionsConfig } from "@/lib/permissions"
import { authFetch } from "@/lib/auth"
import { deliverCommand, sendInOrder } from "@/lib/commandDelivery"
import { pinActiveDevice } from "@/lib/device"
import { admitReceipt } from "@/lib/conversationState"
import { agentKindForDirName, sessionIdFromFileName } from "@/lib/agents"
import { fetchWithModelFallback } from "@/lib/agents/modelFallback"
import { isAccessRefusal } from "@/lib/sessionAccessEvents"
import type { SessionSettingField } from "../../shared/contracts/sessionSettings"

export type PtyChatStatus = "idle" | "connected" | "error"

interface UsePtyChatOpts {
  sessionSource: SessionSource | null
  /** The parsed session's UUID — used to resume the active agent session. Falls back to fileName-based derivation. */
  parsedSessionId?: string | null
  cwd?: string
  /** Sent only when given: without it the session keeps its own permission mode. */
  permissions?: PermissionsConfig
  onPermissionsApplied?: () => void
  model?: string
  effort?: string
  contextWindowTokens?: number | null
  fastMode?: boolean
  ultracode?: boolean
  /** The settings the user picked, which the send names so that they, not the session's stored ones, take effect. */
  settingsChange?: readonly SessionSettingField[]
  /** Called once a send naming a settings change went through. */
  onSettingsChangeSent?: () => void
  mcpConfig?: string | null
  onModelRejected?: (model: string) => void
  /** Prevent all session mutations while another process owns the session. */
  readOnly?: boolean
  /** Called when there's no session yet (pending). Should create one and return the new sessionId. */
  onCreateSession?: (
    message: string,
    images?: Array<{ data: string; mediaType: string }>,
    onCreated?: ComposerCreated,
  ) => Promise<string | null>
}

/** A sent message shown until the timeline has it. */
interface PendingMessage { id: string; text: string }

const NO_SETTINGS_CHANGE: readonly SessionSettingField[] = []

export function usePtyChat({ sessionSource, parsedSessionId, cwd, permissions, onPermissionsApplied, model, effort, contextWindowTokens, fastMode, ultracode, settingsChange = NO_SETTINGS_CHANGE, onSettingsChangeSent, mcpConfig, onModelRejected, readOnly = false, onCreateSession }: UsePtyChatOpts) {
  const [status, setStatus] = useState<PtyChatStatus>("idle")
  const [error, setError] = useState<string | undefined>()
  const [pending, setPending] = useState<readonly PendingMessage[]>([])
  const pendingMessages = useMemo(() => pending.map((message) => message.text), [pending])
  /** Messages waiting for the connection to come back. */
  const [waitingCount, setWaitingCount] = useState(0)

  // Track active requests per session so concurrent sessions work
  const activeAbortRef = useRef<AbortController | null>(null)
  const deliveryControllers = useRef(new Set<AbortController>())
  const sessionIdRef = useRef<string | null>(null)
  /** Set during session creation to prevent the sessionId-change effect from clearing pendingMessages */
  const creatingRef = useRef(false)

  // Use parsed session ID (actual UUID from JSONL) if available, else derive from fileName
  const fileBasedId = sessionSource?.fileName ? sessionIdFromFileName(sessionSource.fileName) : null
  const sessionId = parsedSessionId || fileBasedId
  const agentKind = sessionSource ? agentKindForDirName(sessionSource.dirName) : null

  /** Reset all in-flight state -- shared by disconnect() and the sessionId-change effect. */
  const resetState = useCallback(() => {
    for (const controller of deliveryControllers.current) controller.abort()
    deliveryControllers.current.clear()
    activeAbortRef.current?.abort()
    activeAbortRef.current = null
    creatingRef.current = false
    setStatus("idle")
    setError(undefined)
    setPending([])
  }, [])

  // When session changes, abort any in-flight request and reset state.
  // During session creation, the sessionId changes from null → UUID when
  // FINALIZE_SESSION fires. In that case, preserve pendingMessages so
  // usePendingPrompts can consume them smoothly as turns render.
  useEffect(() => {
    if (sessionIdRef.current !== sessionId) {
      if (creatingRef.current) {
        // Session just transitioned from pending → created.
        // Keep pendingMessages intact for smooth handoff; just update tracking.
        creatingRef.current = false
        activeAbortRef.current?.abort()
        activeAbortRef.current = null
        setStatus("idle")
        setError(undefined)
      } else {
        resetState()
      }
      sessionIdRef.current = sessionId
    }
  }, [sessionId, resetState])

  // Abort any in-flight request on unmount
  useEffect(() => {
    const controllers = deliveryControllers.current
    return () => {
      for (const controller of controllers) controller.abort()
      activeAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (readOnly) resetState()
  }, [readOnly, resetState])

  /**
   * Resolves false when the message was not sent because the session may not
   * be driven here — read-only, or the server refused the caller's access — so
   * the composer can keep it.
   */
  const sendMessage = useCallback(
    async (text: string, images?: Array<{ data: string; mediaType: string }>, onCreated?: ComposerCreated): Promise<boolean> => {
      if (readOnly) return false
      const pendingId = crypto.randomUUID()
      const dropPending = () => setPending(prev => prev.filter((message) => message.id !== pendingId))
      // If there's no sessionId yet, this is a pending session — create it first
      if (!sessionId && onCreateSession) {
        setPending(prev => [...prev, { id: pendingId, text }])
        setStatus("connected")
        setError(undefined)
        creatingRef.current = true
        onPermissionsApplied?.()

        try {
          const newSessionId = await (onCreated ? onCreateSession(text, images, onCreated) : onCreateSession(text, images))
          if (!newSessionId) {
            // createAndSend handles its own error state; just reset ours
            creatingRef.current = false
            setStatus("idle")
            setPending([])
            return false
          }
          // Session was created and first message was sent.
          // Don't clear pendingMessages — usePendingPrompts will consume them
          // once the session's turns are rendered, ensuring a smooth transition.
          setStatus("idle")
        } catch (err) {
          creatingRef.current = false
          setError(err instanceof Error ? err.message : "Failed to create session")
          setStatus("error")
          setPending([])
          return false
        }
        return true
      }

      if (!sessionId) return false

      setPending(prev => [...prev, { id: pendingId, text }])
      setStatus("connected")
      setError(undefined)

      onPermissionsApplied?.()

      const abortController = new AbortController()
      deliveryControllers.current.add(abortController)
      activeAbortRef.current = abortController
      const pin = pinActiveDevice()

      try {
        const requestBody = {
          sessionId,
          message: text,
          images: images || undefined,
          cwd: cwd || undefined,
          permissions,
          effort: effort || undefined,
          contextWindowTokens,
          // Turned off, these go out only as a pick, to replace the stored setting.
          fastMode: fastMode || settingsChange.includes("fastMode") ? fastMode : undefined,
          ultracode: ultracode || settingsChange.includes("ultracode") ? ultracode : undefined,
          mcpConfig: mcpConfig || undefined,
          settingsChange: settingsChange.length > 0 ? settingsChange : undefined,
        }

        const { signal } = abortController
        const { res, errorMessage, receipt } = await sendInOrder(sessionId, { signal, pin }, (deadline) => fetchWithModelFallback(
          (modelOverride) => deliverCommand("/api/send-message", { ...requestBody, model: modelOverride }, {
            signal,
            pin,
            deadline,
            onWaiting: (waiting) => setWaitingCount((count) => count + (waiting ? 1 : -1)),
          }),
          {
            model,
            agentKind,
            errorFallback: (r) => `Request failed (${r.status})`,
            onModelRejected,
          },
        ))
        deliveryControllers.current.delete(abortController)
        // The timeline now shows the accepted command from the queue instead of the optimistic copy.
        if (!res.ok || (receipt && admitReceipt(receipt))) dropPending()

        // Only update state if this is still the active request for this session
        if (activeAbortRef.current === abortController) {
          if (!res.ok) {
            setError(errorMessage || `Request failed (${res.status})`)
            setStatus("error")
          } else {
            setStatus("idle")
          }
        }
        if (res.ok && settingsChange.length > 0) onSettingsChangeSent?.()
        return res.ok && !isAccessRefusal(res)
      } catch (err: unknown) {
        deliveryControllers.current.delete(abortController)
        dropPending()
        if (err instanceof Error && err.name === "AbortError") {
          // Cancellation cannot confirm delivery; keep the composer journal recoverable.
          return false
        }
        if (activeAbortRef.current === abortController) {
          setError(err instanceof Error ? err.message : "Unknown error")
          setStatus("error")
        }
        return false
      }
    },
    [sessionId, agentKind, cwd, permissions, onPermissionsApplied, model, effort, contextWindowTokens, fastMode, ultracode, settingsChange, onSettingsChangeSent, mcpConfig, onModelRejected, readOnly, onCreateSession]
  )

  /** Abort the in-flight HTTP request without stopping the server-side agent.
   *  Used when switching sessions to free the connection immediately. */
  const disconnect = useCallback(() => {
    resetState()
  }, [resetState])

  /** Send a stop request to the server for the current session. */
  const sendStopRequest = useCallback(() => {
    if (!sessionId || readOnly) return
    authFetch("/api/interrupt-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {})
  }, [sessionId, readOnly])

  const interrupt = useCallback(() => {
    for (const controller of deliveryControllers.current) controller.abort()
    activeAbortRef.current = null
    sendStopRequest()
    setStatus("idle")
    setPending([])
  }, [sendStopRequest])

  // stopAgent is semantically identical to interrupt — kept as a separate
  // export so callers can choose the name that best fits their context.
  const stopAgent = interrupt

  /** Remove the oldest pending message (consumed by a new turn) */
  const consumePending = useCallback((count = 1) => {
    setPending(prev => prev.slice(count))
  }, [])

  const waitingDelivery = useMemo(() => waitingCount > 0 ? { cancel: disconnect } : null, [waitingCount, disconnect])

  return {
    status,
    error,
    pendingMessages,
    waitingDelivery,
    sendMessage,
    disconnect,
    interrupt,
    stopAgent,
    consumePending,
    isConnected: status === "connected",
  }
}
