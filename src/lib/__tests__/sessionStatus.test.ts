import { describe, it, expect } from "vitest"
import {
  deriveSessionStatus,
  getStatusLabel,
} from "../../../shared/session/sessionStatus"

describe("deriveSessionStatus", () => {
  it("says an API request is being retried until the agent replies", () => {
    const failed = { type: "system", subtype: "api_error", retryAttempt: 2, maxRetries: 10, retryInMs: 1009, error: { isNetworkDown: true } }
    const records = [{ type: "user", message: { role: "user", content: "hello" } }, failed]
    expect(deriveSessionStatus(records)).toEqual({ status: "processing", pendingQueue: 0, retry: { attempt: 2, max: 10, offline: true } })
    const replied = [...records, { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Read" }] } }]
    expect(deriveSessionStatus(replied)).not.toHaveProperty("retry")
  })

  it("returns idle for empty messages", () => {
    expect(deriveSessionStatus([])).toEqual({ status: "idle" })
  })

  it("returns completed when last assistant has end_turn and there was user activity", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns idle when end_turn but no real user messages", () => {
    const msgs = [
      { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("returns idle when end_turn and only meta user messages", () => {
    const msgs = [
      { type: "user", isMeta: true, message: { role: "user", content: "meta" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("returns thinking when stop_reason is null (streaming)", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { role: "assistant", stop_reason: null, content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("thinking")
  })

  it("returns tool_use with tool name", () => {
    const msgs = [
      { type: "assistant", message: {
        role: "assistant",
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Let me read that" },
          { type: "tool_use", id: "t1", name: "Read", input: {} },
        ],
      }},
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("tool_use")
    expect(result.toolName).toBe("Read")
  })

  it("returns processing for tool_result user message", () => {
    const msgs = [
      { type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Read" }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file contents" }] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("processing")
  })

  it("returns processing for regular user message", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "do something" } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("processing")
  })

  it("skips meta user messages to find real status", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "user", isMeta: true, message: { role: "user", content: "meta" } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("skips system/progress messages to find real status", () => {
    const msgs = [
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "system", subtype: "turn_duration" },
      { type: "progress", data: {} },
    ]
    // No real user messages, so idle not completed
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("skips summary markers to find real status behind them", () => {
    const msgs = [
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "system", subtype: "turn_duration" },
      { type: "summary", summary: "compacted" },
    ]
    // Finished-compaction markers are skipped — live compaction is announced by the runtime
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("skips compact_boundary markers to find real status behind them", () => {
    const msgs = [
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "system", subtype: "turn_duration" },
      { type: "system", subtype: "compact_boundary", content: "Conversation compacted", isMeta: false },
    ]
    // Finished-compaction markers are skipped — live compaction is announced by the runtime
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("skips file-history-snapshot messages to find real status", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "file-history-snapshot", snapshot: {} },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("tracks pending queue count from queue-operations", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "queue-operation", operation: "enqueue" },
      { type: "queue-operation", operation: "enqueue" },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("completed")
    expect(result.pendingQueue).toBe(2)
  })

  it("decrements pending queue count on dequeue", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "queue-operation", operation: "enqueue" },
      { type: "queue-operation", operation: "enqueue" },
      { type: "queue-operation", operation: "dequeue" },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("completed")
    expect(result.pendingQueue).toBe(1)
  })

  it("clamps pending queue count to 0 when negative", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "queue-operation", operation: "dequeue" },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.pendingQueue).toBe(0)
  })

  it("treats unknown stop_reason as thinking (catch-all)", () => {
    const msgs = [
      { type: "assistant", message: { stop_reason: "max_tokens", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("thinking")
  })

  it("handles multiple system/progress messages after end_turn", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
      { type: "system", subtype: "turn_duration" },
      { type: "progress", data: {} },
      { type: "system", subtype: "something_else" },
      { type: "file-history-snapshot" },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })
})

describe("deriveSessionStatus — deferred", () => {
  it("returns deferred when latest event is hook_progress with decision:defer", () => {
    const msgs = [
      { type: "user", message: { role: "user", content: "do something" } },
      { type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Edit" }] } },
      { type: "progress", data: { type: "hook_progress", hook_event_name: "PreToolUse", decision: "defer" } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("deferred")
  })

  it("returns deferred when decision is on hookSpecificOutput.permissionDecision", () => {
    const msgs = [
      { type: "progress", data: { type: "hook_progress", hookSpecificOutput: { permissionDecision: "defer" } } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("deferred")
  })

  it("does not return deferred when a non-defer progress follows a defer progress", () => {
    const msgs = [
      { type: "progress", data: { type: "hook_progress", decision: "defer" } },
      { type: "progress", data: { type: "hook_progress", decision: "allow" } },
    ]
    // Latest meaningful event is the non-defer progress — falls through to idle
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("does not return deferred when a later assistant message follows the defer", () => {
    const msgs = [
      { type: "progress", data: { type: "hook_progress", decision: "defer" } },
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { stop_reason: "end_turn", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("does not crash on progress with missing data fields (defensive)", () => {
    const msgs = [
      { type: "progress", data: {} },
    ]
    expect(() => deriveSessionStatus(msgs)).not.toThrow()
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })

  it("does not return deferred for non-hook_progress progress type", () => {
    const msgs = [
      { type: "progress", data: { type: "agent_progress", decision: "defer" } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("idle")
  })
})

// ── Background agents / tasks (Claude) ─────────────────────────────────────

/** A user line recording a background Agent/Workflow launch. */
function asyncLaunch(toolUseId: string, taskId: string, description?: string) {
  return {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Async agent launched successfully." }],
    },
    toolUseResult: { isAsync: true, status: "async_launched", agentId: taskId, description },
  }
}

function notificationText(toolUseId: string, taskId: string) {
  return `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>`
}

const userPrompt = { type: "user", message: { role: "user", content: "go do things" } }
const endTurn = { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [] } }

describe("deriveSessionStatus — background agents (Claude)", () => {
  it("returns awaiting_agents when end_turn but a launched agent has not notified", () => {
    const result = deriveSessionStatus([
      userPrompt,
      asyncLaunch("tu1", "ag1", "Explore the parser"),
      endTurn,
    ])
    expect(result.status).toBe("awaiting_agents")
    expect(result.pendingAgents).toBe(1)
    expect(result.pendingAgentDescriptions).toEqual(["Explore the parser"])
  })

  it("returns completed once the task-notification was consumed as a user message", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [] } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("matches notifications by task-id alone (agentId)", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "user", message: { role: "user", content: [{ type: "text", text: notificationText("other", "ag1") }] } },
      endTurn,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("counts only the still-pending launches", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1", "first"),
      asyncLaunch("tu2", "ag2", "second"),
      endTurn,
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      endTurn,
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("awaiting_agents")
    expect(result.pendingAgents).toBe(1)
    expect(result.pendingAgentDescriptions).toEqual(["second"])
  })

  it("describes each pending agent with its launch time and tool call", () => {
    const result = deriveSessionStatus([
      userPrompt,
      { ...asyncLaunch("tu1", "ag1", "Explore the parser"), timestamp: "2026-10-14T10:00:00.000Z" },
      endTurn,
    ])
    expect(result.backgroundAgents).toEqual([
      { description: "Explore the parser", startedAt: "2026-10-14T10:00:00.000Z", toolUseId: "tu1", done: false },
    ])
  })

  it("keeps agents that finished during the current wait in the batch", () => {
    const result = deriveSessionStatus([
      userPrompt,
      asyncLaunch("tu1", "ag1", "first"),
      asyncLaunch("tu2", "ag2", "second"),
      asyncLaunch("tu3", "ag3", "third"),
      endTurn,
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      endTurn,
    ])
    expect(result.pendingAgents).toBe(2)
    expect(result.pendingAgentDescriptions).toEqual(["second", "third"])
    expect(result.backgroundAgents?.map(({ description, done }) => ({ description, done }))).toEqual([
      { description: "first", done: true },
      { description: "second", done: false },
      { description: "third", done: false },
    ])
  })

  it("starts a new batch once every earlier agent had finished", () => {
    const result = deriveSessionStatus([
      userPrompt,
      asyncLaunch("tu1", "ag1", "earlier"),
      endTurn,
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      endTurn,
      userPrompt,
      asyncLaunch("tu2", "ag2", "later"),
      endTurn,
    ])
    expect(result.backgroundAgents?.map((agent) => agent.description)).toEqual(["later"])
  })

  it("treats a TaskStop call as resolving the stopped task", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "ts1", name: "TaskStop", input: { task_id: "ag1" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "ts1", content: "stopped" }] } },
      endTurn,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns processing while a completion notification is queued but not delivered", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "queue-operation", operation: "enqueue", content: notificationText("tu1", "ag1") },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("processing")
    // Internal wakeups are not user-queued prompts
    expect(result.pendingQueue).toBe(0)
  })

  it("returns processing while a notification attachment is being delivered", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "queue-operation", operation: "enqueue", content: notificationText("tu1", "ag1") },
      { type: "queue-operation", operation: "remove", content: notificationText("tu1", "ag1") },
      { type: "attachment", attachment: { type: "queued_command", prompt: notificationText("tu1", "ag1"), commandMode: "task-notification" } },
    ]
    expect(deriveSessionStatus(msgs).status).toBe("processing")
  })

  it("returns completed after the delivered notification was processed in a later turn", () => {
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "queue-operation", operation: "enqueue", content: notificationText("tu1", "ag1") },
      { type: "queue-operation", operation: "remove", content: notificationText("tu1", "ag1") },
      { type: "attachment", attachment: { type: "queued_command", prompt: notificationText("tu1", "ag1"), commandMode: "task-notification" } },
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      endTurn,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("does not treat a background Bash task as a pending agent", () => {
    const msgs = [
      userPrompt,
      {
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu9", content: "Command running in background with ID: bay1" }] },
        toolUseResult: { stdout: "", stderr: "", backgroundTaskId: "bay1" },
      },
      endTurn,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("treats a consumed notification as delivered even when its enqueue has no remove", () => {
    // Real transcripts write far more notification enqueues than removes; the
    // wakeup must not read as "processing" forever once the notification was
    // consumed as a user message and the agent finished the follow-up turn.
    const msgs = [
      userPrompt,
      asyncLaunch("tu1", "ag1"),
      endTurn,
      { type: "queue-operation", operation: "enqueue", content: notificationText("tu1", "ag1") },
      { type: "user", message: { role: "user", content: notificationText("tu1", "ag1") } },
      endTurn,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("keeps user-queued prompts in pendingQueue while excluding notifications", () => {
    const msgs = [
      userPrompt,
      endTurn,
      { type: "queue-operation", operation: "enqueue", content: "real user prompt" },
      { type: "queue-operation", operation: "enqueue", content: notificationText("tu1", "ag1") },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.pendingQueue).toBe(1)
  })
})

// ── Background agents (Codex collab) ────────────────────────────────────────

describe("deriveSessionStatus — Codex collab agents", () => {
  const sessionMeta = { type: "session_meta", payload: { id: "x" } }
  const taskComplete = { type: "event_msg", payload: { type: "task_complete" } }

  function spawn(callId: string, agentId: string, taskName = "researcher") {
    return [
      { type: "response_item", payload: { type: "function_call", name: "spawn_agent", call_id: callId, arguments: `{"message":"do work","task_name":"${taskName}"}` } },
      { type: "response_item", payload: { type: "function_call_output", call_id: callId, output: `{"agent_id":"${agentId}","task_name":"/root/${taskName}"}` } },
    ]
  }

  it("returns awaiting_agents when task_complete but a spawned agent is still running", () => {
    const result = deriveSessionStatus([sessionMeta, ...spawn("c1", "agA"), taskComplete])
    expect(result.status).toBe("awaiting_agents")
    expect(result.pendingAgents).toBe(1)
  })

  it("returns completed once wait_agent reports the agent finished", () => {
    const msgs = [
      sessionMeta,
      ...spawn("c1", "agA"),
      { type: "response_item", payload: { type: "function_call", name: "wait_agent", call_id: "c2", arguments: "{}" } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: `{"status":{"agA":{"completed":"done"}}}` } },
      taskComplete,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns completed when the agent sent FINAL_ANSWER", () => {
    const msgs = [
      sessionMeta,
      ...spawn("c1", "agA"),
      { type: "event_msg", payload: { type: "sub_agent_activity", agent_thread_id: "agA", agent_path: "/root/researcher", kind: "started", event_id: "c1" } },
      { type: "response_item", payload: { type: "agent_message", author: "/root/researcher", recipient: "/root", content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER\nPayload:\nall done" }] } },
      taskComplete,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns completed once a SubAgentActivity item reports the agent completed", () => {
    const activity = (kind: string, id: string) => ({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "SubAgentActivity", id, kind, agent_thread_id: "agA", agent_path: "/root/researcher" } },
    })
    const running = [sessionMeta, ...spawn("c1", "agA"), activity("started", "c1"), taskComplete]
    expect(deriveSessionStatus(running).status).toBe("awaiting_agents")
    expect(deriveSessionStatus([...running, activity("completed", "subagent-completed-1")]).status).toBe("completed")
  })

  it("handles agent-id renumbering between spawn output and activity events", () => {
    const msgs = [
      sessionMeta,
      ...spawn("c1", "prov1"),
      { type: "event_msg", payload: { type: "sub_agent_activity", agent_thread_id: "threadZ", agent_path: "/root/researcher", kind: "started", event_id: "c1" } },
      { type: "event_msg", payload: { type: "sub_agent_activity", agent_thread_id: "threadZ", agent_path: "/root/researcher", kind: "interrupted" } },
      taskComplete,
    ]
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("keeps agents that finished during the wait in the batch", () => {
    const result = deriveSessionStatus([
      sessionMeta,
      ...spawn("c1", "agA", "parser"),
      ...spawn("c2", "agB", "renderer"),
      { type: "response_item", payload: { type: "function_call", name: "wait_agent", call_id: "c3", arguments: "{}" } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c3", output: `{"status":{"agA":{"completed":"done"}}}` } },
      taskComplete,
    ])
    expect(result.status).toBe("awaiting_agents")
    expect(result.pendingAgentDescriptions).toEqual(["renderer"])
    expect(result.backgroundAgents).toEqual([
      { description: "parser", done: true },
      { description: "renderer", done: false },
    ])
  })

  it("keeps a renumbered agent's place and description in the batch", () => {
    const result = deriveSessionStatus([
      sessionMeta,
      ...spawn("c1", "prov1", "parser"),
      ...spawn("c2", "agB", "renderer"),
      { type: "event_msg", payload: { type: "sub_agent_activity", agent_thread_id: "threadZ", agent_path: "/root/parser", kind: "started", event_id: "c1" } },
      taskComplete,
    ])
    expect(result.backgroundAgents).toEqual([
      { description: "parser", done: false },
      { description: "renderer", done: false },
    ])
  })

  it("normalizes collab tool names for the tool_use status", () => {
    const msgs = [
      sessionMeta,
      { type: "response_item", payload: { type: "function_call", name: "collab__waitAgent", call_id: "c2" } },
    ]
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("tool_use")
    expect(result.toolName).toBe("wait_agent")
  })
})

describe("getStatusLabel", () => {
  it("returns null for idle", () => {
    expect(getStatusLabel("idle")).toBeNull()
  })

  it("returns null for undefined", () => {
    expect(getStatusLabel(undefined)).toBeNull()
  })

  it("returns Thinking... for thinking", () => {
    expect(getStatusLabel("thinking")).toBe("Thinking...")
  })

  it("returns tool name for tool_use", () => {
    expect(getStatusLabel("tool_use", "Edit")).toBe("Using Edit")
  })

  it("returns Running agents... for Agent tool", () => {
    expect(getStatusLabel("tool_use", "Agent")).toBe("Running agents...")
    expect(getStatusLabel("tool_use", "TaskOutput")).toBe("Running agents...")
  })

  it("returns generic label for tool_use without name", () => {
    expect(getStatusLabel("tool_use")).toBe("Using tool...")
  })

  it("returns Processing... for processing", () => {
    expect(getStatusLabel("processing")).toBe("Processing...")
  })

  it("returns Compressing context... for compacting", () => {
    expect(getStatusLabel("compacting")).toBe("Compressing context...")
  })

  it("returns Awaiting permission review for deferred", () => {
    expect(getStatusLabel("deferred")).toBe("Awaiting permission review")
  })

  it("returns Done for completed", () => {
    expect(getStatusLabel("completed")).toBe("Done")
  })

  it("labels awaiting_agents with the pending count", () => {
    expect(getStatusLabel("awaiting_agents", undefined, undefined, 2)).toBe("Waiting on 2 agents...")
    expect(getStatusLabel("awaiting_agents", undefined, undefined, 1)).toBe("Waiting on 1 agent...")
    expect(getStatusLabel("awaiting_agents")).toBe("Waiting on agents...")
  })

  it("returns Running agents... for Codex collab tools", () => {
    expect(getStatusLabel("tool_use", "wait_agent")).toBe("Running agents...")
    expect(getStatusLabel("tool_use", "spawn_agent")).toBe("Running agents...")
  })
})

// ── deriveCodexSessionStatus (via deriveSessionStatus dispatch) ───────────

describe("deriveSessionStatus — Codex format", () => {
  function codexMsgs(items: Array<{ type: string; payload?: Record<string, unknown> }>) {
    // Start with a session_meta so the Codex dispatch is triggered
    return [
      { type: "session_meta", payload: { id: "test" } },
      ...items,
    ]
  }

  it("returns idle for empty Codex messages (only session_meta)", () => {
    const result = deriveSessionStatus([{ type: "session_meta", payload: { id: "x" } }])
    expect(result.status).toBe("idle")
  })

  it("returns completed on task_complete event", () => {
    const msgs = codexMsgs([
      { type: "event_msg", payload: { type: "task_complete" } },
    ])
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns processing on task_started event", () => {
    const msgs = codexMsgs([
      { type: "event_msg", payload: { type: "task_started" } },
    ])
    expect(deriveSessionStatus(msgs).status).toBe("processing")
  })

  it("returns thinking on agent_message event", () => {
    const msgs = codexMsgs([
      { type: "event_msg", payload: { type: "agent_message" } },
    ])
    expect(deriveSessionStatus(msgs).status).toBe("thinking")
  })

  it("skips token_count events to find real status", () => {
    const msgs = codexMsgs([
      { type: "event_msg", payload: { type: "task_complete" } },
      { type: "event_msg", payload: { type: "token_count" } },
    ])
    // Walks backward — token_count is skipped, finds task_complete
    expect(deriveSessionStatus(msgs).status).toBe("completed")
  })

  it("returns tool_use with toolName on function_call", () => {
    const msgs = codexMsgs([
      { type: "response_item", payload: { type: "function_call", name: "bash" } },
    ])
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("tool_use")
    expect(result.toolName).toBe("bash")
  })

  it("returns thinking on assistant message response_item", () => {
    const msgs = codexMsgs([
      { type: "response_item", payload: { type: "message", role: "assistant" } },
    ])
    expect(deriveSessionStatus(msgs).status).toBe("thinking")
  })

  it("returns processing on user message response_item", () => {
    const msgs = codexMsgs([
      { type: "response_item", payload: { type: "message", role: "user" } },
    ])
    expect(deriveSessionStatus(msgs).status).toBe("processing")
  })

  it("walks backward — returns status from most recent meaningful event", () => {
    const msgs = codexMsgs([
      { type: "event_msg", payload: { type: "task_complete" } },
      { type: "response_item", payload: { type: "function_call", name: "ls" } },
    ])
    // Most recent is function_call
    const result = deriveSessionStatus(msgs)
    expect(result.status).toBe("tool_use")
    expect(result.toolName).toBe("ls")
  })
})

describe("deriveSessionStatus — Copilot format", () => {
  it("tracks a tool call and waits for session idle before completing", () => {
    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "run tests" } },
      { type: "tool.execution_start", data: { toolName: "shell" } },
    ])).toEqual({ status: "tool_use", toolName: "shell" })

    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "run tests" } },
      { type: "assistant.message", data: { toolRequests: [{ name: "shell" }] } },
      { type: "assistant.turn_end", data: {} },
    ])).toEqual({ status: "processing" })

    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "run tests" } },
      { type: "assistant.message", data: { content: "Done" } },
      { type: "assistant.turn_end", data: {} },
    ])).toEqual({ status: "completed" })
  })

  it("ignores nested subagent events when deriving the root status", () => {
    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "assistant.message", data: { toolRequests: [{ name: "shell" }] } },
      { type: "assistant.turn_end", data: {} },
      { type: "tool.execution_start", agentId: "subagent-1", data: { toolName: "shell" } },
    ])).toEqual({ status: "processing" })
  })

  it("reports an interrupted tool turn as completed", () => {
    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "run a long command" } },
      { type: "assistant.message", data: { toolRequests: [{ name: "shell" }] } },
      { type: "tool.execution_start", data: { toolName: "shell" } },
      { type: "abort", data: {} },
      { type: "assistant.turn_end", data: {} },
    ])).toEqual({ status: "completed" })
  })

  it.each([
    ["abort", {}, { status: "completed" }],
    ["session.shutdown", {}, { status: "completed" }],
    ["session.error", { message: "model failed" }, {
      status: "completed",
      terminalReason: "model failed",
      failure: { reason: "other", message: "model failed" },
    }],
  ])("clears stale nested agents on root %s", (type, data, expected) => {
    expect(deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      {
        type: "subagent.started",
        agentId: "subagent-1",
        data: { agentDisplayName: "Old worker" },
      },
      { type, data },
    ])).toEqual(expected)
  })

  it("allows activity after shutdown to become active again", () => {
    const resumed = [
      { type: "session.start", data: { sessionId: "copilot-1" } },
      {
        type: "subagent.started",
        agentId: "subagent-old",
        data: { agentDisplayName: "Old worker" },
      },
      { type: "session.shutdown", data: {} },
      { type: "session.resume", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "Continue" } },
    ]

    expect(deriveSessionStatus(resumed)).toEqual({ status: "processing" })
    expect(deriveSessionStatus([
      ...resumed,
      {
        type: "subagent.started",
        agentId: "subagent-new",
        data: { agentDisplayName: "New worker" },
      },
    ])).toEqual({
      status: "awaiting_agents",
      pendingAgents: 1,
      pendingAgentDescriptions: ["New worker"],
      pendingQueue: 0,
      backgroundAgents: [{ description: "New worker", done: false }],
    })
  })

  it("keeps a subagent that finished during the wait in the batch", () => {
    const result = deriveSessionStatus([
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "delegate" } },
      { type: "subagent.started", agentId: "a", timestamp: "2026-10-14T10:00:00.000Z", data: { agentDisplayName: "First" } },
      { type: "subagent.started", agentId: "b", timestamp: "2026-10-14T10:00:01.000Z", data: { agentDisplayName: "Second" } },
      { type: "subagent.completed", agentId: "a", data: {} },
    ])
    expect(result.pendingAgents).toBe(1)
    expect(result.backgroundAgents).toEqual([
      { description: "First", startedAt: "2026-10-14T10:00:00.000Z", done: true },
      { description: "Second", startedAt: "2026-10-14T10:00:01.000Z", done: false },
    ])
  })

  it("dismisses only the permission request that completed", () => {
    const activeTool = [
      { type: "session.start", data: { sessionId: "copilot-1" } },
      { type: "user.message", data: { content: "create a file" } },
      { type: "tool.execution_start", data: { toolName: "create" } },
    ]

    expect(deriveSessionStatus([
      ...activeTool,
      { type: "permission.requested", data: { requestId: "path" } },
      { type: "permission.completed", data: { requestId: "path", result: { kind: "approved" } } },
    ])).toEqual({ status: "thinking" })

    expect(deriveSessionStatus([
      ...activeTool,
      { type: "permission.requested", data: { requestId: "still-pending" } },
      { type: "permission.requested", data: { requestId: "path" } },
      { type: "permission.completed", data: { requestId: "path", result: { kind: "approved" } } },
    ])).toEqual({ status: "deferred" })
  })
})
