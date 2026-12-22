import { useState, useEffect, useRef, useMemo } from "react"
import { authFetch } from "@/lib/auth"
import { deviceScopedKey } from "@/lib/device"
import { useSessionContext } from "@/contexts/SessionContext"
import { isSharedPath } from "@/lib/sharePath"
import { joinLinePage, type TailResponse } from "@/lib/sessionLoader"
import type { SubAgentMessage, ToolCall, ContentBlock } from "../../shared/session/types"
import { isCodexSessionText, parseCodexSession } from "../../shared/session/codex"
import { liftElidedCalls } from "../../shared/session/resultProjection"
import { linesBeforeFirstTurn } from "../../shared/session/pageCuts"
import { agentKindForDirName, formatFor, type AgentFormat } from "../../shared/session/agents"
import { RESULT_PROJECTION } from "../../shared/contracts/toolResults"

function extractToolResultText(content: string | ContentBlock[] | undefined | null): string {
  if (!content) return ""
  if (typeof content === "string") return content
  return content
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
}

function isAgentCallsOnly(content: unknown): boolean {
  return Array.isArray(content) && content.length > 0
    && (content as ContentBlock[]).every((block) => block.type === "tool_use" && (block.name === "Agent" || block.name === "Task"))
}

/**
 * Parses a subagent JSONL file into SubAgentMessage[].
 * Supports native Codex rollouts and Claude user/assistant transcript records.
 */
export function parseSubagentJsonl(jsonlText: string, agentId: string): SubAgentMessage[] {
  if (isCodexSessionText(jsonlText)) {
    const session = parseCodexSession(jsonlText)
    return session.turns
      .filter((turn) =>
        turn.assistantText.length > 0 ||
        turn.thinking.length > 0 ||
        turn.toolCalls.length > 0
      )
      .map((turn) => ({
        agentId,
        agentName: null,
        subagentType: null,
        type: "assistant" as const,
        content: turn.assistantText.join("\n\n"),
        toolCalls: turn.toolCalls,
        thinking: turn.thinking.map((block) => block.thinking),
        text: [...turn.assistantText],
        timestamp: turn.timestamp,
        tokenUsage: turn.tokenUsage,
        model: turn.model,
        isBackground: true,
      }))
  }

  const messages: SubAgentMessage[] = []
  const pendingToolCalls = new Map<string, ToolCall>()
  // A fork's transcript opens with the parent's own call that started it.
  let awaitingForkSpawn = false

  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(trimmed)
    } catch {
      continue
    }

    const type = raw.type as string
    if (type === "fork-context-ref") {
      awaitingForkSpawn = true
      continue
    }
    if (type !== "user" && type !== "assistant") continue

    const message = raw.message as { role: string; content: unknown; model?: string; id?: string; usage?: Record<string, number> }
    if (!message) continue

    const content = message.content
    if (awaitingForkSpawn && type === "assistant" && isAgentCallsOnly(content)) continue
    awaitingForkSpawn = false
    const timestamp = (raw.timestamp as string) ?? ""

    if (type === "assistant") {
      const msg: SubAgentMessage = {
        agentId,
        agentName: null,
        subagentType: null,
        type: "assistant",
        content,
        toolCalls: [],
        thinking: [],
        text: [],
        timestamp,
        tokenUsage: message.usage ? {
          input_tokens: message.usage.input_tokens ?? 0,
          output_tokens: message.usage.output_tokens ?? 0,
          cache_creation_input_tokens: message.usage.cache_creation_input_tokens ?? 0,
          cache_read_input_tokens: message.usage.cache_read_input_tokens ?? 0,
        } : null,
        model: message.model ?? null,
        isBackground: true,
      }

      if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          if (block.type === "thinking") {
            msg.thinking.push(block.thinking)
          } else if (block.type === "text") {
            msg.text.push(block.text)
          } else if (block.type === "tool_use") {
            const tc: ToolCall = {
              id: block.id,
              name: block.name,
              input: block.input as Record<string, unknown>,
              result: null,
              isError: false,
              timestamp,
            }
            msg.toolCalls.push(tc)
            pendingToolCalls.set(block.id, tc)
          }
        }
      }

      messages.push(msg)
    } else if (type === "user") {
      if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          if (block.type === "tool_result") {
            const tc = pendingToolCalls.get(block.tool_use_id)
            if (tc) {
              tc.result = extractToolResultText(block.content)
              tc.isError = block.is_error ?? false
            }
          }
        }
      }
    }
  }

  return messages
}

interface OlderPage {
  lines: string[]
  byteOffset: number
  hasMore: boolean
  unit?: "turns"
  cutTurn?: boolean
}

/** How far back past the tail a return that may have begun above its page is followed. */
export const RETURN_READ_BACK_BYTES = 1024 * 1024

/**
 * The end of a finished sub-agent's transcript, back to its return: the last
 * message carrying text, all the panel shows of it. A short tail usually
 * holds it. Pages go back a turn at a time while there is none yet, or while
 * it is the page's first message and so may have begun above the page, up to
 * `RETURN_READ_BACK_BYTES`. An older server pages by lines, which say nothing
 * of where turns begin, so there the first text found is the return.
 */
export async function loadSubagentReturn(
  transcriptUrl: string,
  agentId: string,
  format: Pick<AgentFormat, "pageCuts">,
): Promise<SubAgentMessage[] | null> {
  const tailRes = await authFetch(`${transcriptUrl}?tail=1&projection=${RESULT_PROJECTION}`, { priority: "auto" })
  if (!tailRes.ok) return null
  const tail = await tailRes.json() as TailResponse
  const prologue = linesBeforeFirstTurn(format, tail.headerLines)
  let lines = tail.tailLines
  let { byteOffset, hasMore } = tail
  let turnPage = false
  let startsOnTurn = false
  let pagesLines = false

  for (;;) {
    const text = turnPage ? [...prologue, ...lines] : joinLinePage(tail.headerLines, prologue, lines, hasMore)
    const messages = parseSubagentJsonl(text.join("\n"), agentId)
    const shown = messages.findLastIndex((message) => message.text.length > 0)
    const whole = shown > 0 || startsOnTurn || pagesLines || tail.byteOffset - byteOffset >= RETURN_READ_BACK_BYTES
    if (!hasMore || (shown >= 0 && whole)) {
      for (const message of messages) liftElidedCalls(message.toolCalls)
      return messages
    }
    const olderRes = await authFetch(`${transcriptUrl}?before=${byteOffset}&count=1&unit=turns&projection=${RESULT_PROJECTION}`, { priority: "auto" })
    if (!olderRes.ok) return null
    const older = await olderRes.json() as OlderPage
    lines = [...older.lines, ...lines]
    ;({ byteOffset, hasMore } = older)
    turnPage = older.unit === "turns"
    startsOnTurn = turnPage && !older.cutTurn
    pagesLines = !turnPage
  }
}

// Module-level cache: keyed by "dirName/sessionId/agentId"
const subagentCache = new Map<string, SubAgentMessage[]>()

/**
 * Lazy-loads subagent JSONL content when background agents only have
 * an async_launched summary (v2.1.63+ format without inline agent_progress).
 *
 * Returns the original messages if they already have content, or enriched
 * messages from the end of the subagent transcript (`loadSubagentReturn`).
 *
 * A share guest cannot load any of it: the subagent URL names four identity
 * segments and the guest allowlist admits exactly two, which is the same rule
 * that stops a guest enumerating sessions. So the fetch is skipped rather than
 * fired at a guaranteed 403, and `unavailable` reports it so the caller can say
 * so instead of expanding to nothing.
 */
export function useSubagentContent(messages: SubAgentMessage[], enabled: boolean): {
  enrichedMessages: SubAgentMessage[]
  isLoading: boolean
  unavailable: boolean
} {
  const { session, sessionSource, isLive } = useSessionContext()
  const [loaded, setLoaded] = useState<Map<string, SubAgentMessage[]>>(new Map())
  const [isLoading, setIsLoading] = useState(false)
  const fetchedRef = useRef(new Set<string>())

  // Identify agents that need lazy loading: summary-only messages with no detailed content.
  // Non-live sessions: load async_launched agents.
  // Live sessions: load agents that have COMPLETED (durationMs set by toolUseResult).
  // Running agents are not loaded here -- Phase 3 polling handles those.
  const agentsToLoad = useMemo(
    () => messages.filter((m) => {
      if (m.text.length > 0 || m.thinking.length > 0 || m.toolCalls.length > 0) return false
      return isLive ? m.durationMs != null : m.status === "async_launched"
    }),
    [isLive, messages]
  )

  const dirName = sessionSource?.dirName
  const sessionId = session?.sessionId

  const sharedSession = isSharedPath(window.location.pathname)

  useEffect(() => {
    if (sharedSession || !enabled || !dirName || !sessionId || agentsToLoad.length === 0) return

    const toFetch: Array<{ agentId: string; cacheKey: string }> = []
    for (const m of agentsToLoad) {
      const cacheKey = deviceScopedKey(`${dirName}/${sessionId}/${m.agentId}`)
      if (fetchedRef.current.has(cacheKey)) continue
      if (subagentCache.has(cacheKey)) {
        // Already cached at module level — pull into local state
        setLoaded((prev) => {
          const next = new Map(prev)
          next.set(m.agentId, subagentCache.get(cacheKey)!)
          return next
        })
        fetchedRef.current.add(cacheKey)
        continue
      }
      toFetch.push({ agentId: m.agentId, cacheKey })
    }

    if (toFetch.length === 0) return

    let cancelled = false
    setIsLoading(true)

    async function fetchAll() {
      const results = new Map<string, SubAgentMessage[]>()
      await Promise.all(
        toFetch.map(async ({ agentId, cacheKey }) => {
          try {
            const url = `/api/sessions/${encodeURIComponent(dirName!)}/${encodeURIComponent(sessionId!)}` +
              `/subagents/agent-${encodeURIComponent(agentId)}.jsonl`
            const parsed = await loadSubagentReturn(url, agentId, formatFor(agentKindForDirName(dirName!)))
            if (!parsed) return
            subagentCache.set(cacheKey, parsed)
            fetchedRef.current.add(cacheKey)
            results.set(agentId, parsed)
          } catch {
            // Subagent file may not exist — silently skip, allowing retry on next expansion
          }
        })
      )
      if (!cancelled && results.size > 0) {
        setLoaded((prev) => {
          const next = new Map(prev)
          for (const [id, msgs] of results) next.set(id, msgs)
          return next
        })
      }
      if (!cancelled) setIsLoading(false)
    }

    fetchAll()
    return () => { cancelled = true }
  }, [sharedSession, enabled, dirName, sessionId, agentsToLoad])

  const enrichedMessages = useMemo(() => {
    if (loaded.size === 0 && agentsToLoad.length === 0) return messages

    const result: SubAgentMessage[] = []
    for (const m of messages) {
      const loadedMsgs = loaded.get(m.agentId)
      if (loadedMsgs && loadedMsgs.length > 0 && (m.status === "async_launched" || m.durationMs != null)) {
        // Carry summary stats from the launch event onto the first loaded message
        const first: SubAgentMessage = {
          ...loadedMsgs[0],
          durationMs: m.durationMs,
          toolUseCount: m.toolUseCount,
          status: m.status,
          prompt: m.prompt,
          agentName: m.agentName,
          subagentType: m.subagentType,
        }
        result.push(first, ...loadedMsgs.slice(1))
      } else {
        result.push(m)
      }
    }
    return result
  }, [messages, loaded, agentsToLoad])

  return {
    enrichedMessages,
    isLoading,
    unavailable: sharedSession && enabled && agentsToLoad.length > 0,
  }
}
