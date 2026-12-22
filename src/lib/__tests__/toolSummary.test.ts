import { describe, expect, it } from "vitest"
import { getCommandText, getToolPresentation, getToolSummary } from "../../../shared/session/toolSummary"

function summarize(name: string, input: Record<string, unknown>): string {
  return getToolSummary({ name, input })
}

describe("consistent tool presentation", () => {
  it.each([
    ["Bash", "functions.exec_command", { cmd: "bun run test" }, "Run command", "Bash"],
    ["Task", "collaboration.spawn_agent", { description: "Check rendering", task_name: "Check rendering" }, "Spawn agent", "Task"],
    ["AskUserQuestion", "functions.request_user_input_async", { questions: [{ question: "Which theme?", title: "Which theme?" }] }, "Ask question", "AskUserQuestion"],
    ["ToolSearch", "functions.tool_search", { query: "search docs" }, "Find tools", "ToolSearch"],
  ])("presents %s and %s as the same operation", (claudeName, codexName, input, label, styleName) => {
    const claude = getToolPresentation({ name: claudeName, input })
    expect(claude).toMatchObject({ label, styleName })
    expect(getToolPresentation({ name: codexName, input })).toEqual(claude)
  })

  it("counts both Claude todos and Codex plan steps", () => {
    expect(getToolPresentation({ name: "TodoWrite", input: { todos: [{ content: "Inspect" }, { content: "Fix" }] } }))
      .toEqual(getToolPresentation({ name: "functions.update_plan", input: { plan: [{ step: "Inspect" }, { step: "Fix" }] } }))
    expect(summarize("TodoWrite", { todos: [{ content: "Inspect" }] })).toBe("1 step")
  })

  it("keeps unknown tool summaries readable and excludes raw orchestration", () => {
    expect(getToolPresentation({ name: "custom_lookup", input: { limit: 10, query: "find\n the\tfile" } }))
      .toMatchObject({ label: "Custom lookup", summary: "find the file" })
    expect(summarize("custom_lookup", { raw: "const internal = 1" })).toBe("")
    expect(summarize("Read", { path: "x".repeat(500) })).toHaveLength(140)
    expect(() => summarize("AskUserQuestion", { questions: [null, 5, {}] })).not.toThrow()
  })

  it("normalizes native aliases to the same operation", () => {
    const style = (name: string) => getToolPresentation({ name, input: {} }).styleName
    expect(style("functions.exec_command")).toBe(style("Bash"))
    expect(style("functions.apply_patch")).toBe(style("Edit"))
  })

  it("presents direct and wrapped web requests consistently", () => {
    const input = { search_query: [{ q: "rendering tools" }] }
    expect(getToolPresentation({ name: "web__run", input })).toEqual(
      getToolPresentation({ name: "exec", input: { raw: `text(await tools.web__run(${JSON.stringify(input)}))` } }),
    )
  })

  it("does not display encrypted agent message content in summaries", () => {
    const message = "gAAAAABencrypted_payload_123=="
    expect(summarize("send_message", { target: "reviewer", message })).toBe("reviewer · Encrypted message")
    expect(summarize("spawn_agent", { message })).toBe("Encrypted message")
    expect(summarize("SendMessage", { to: "reviewer", message })).toBe("reviewer · Encrypted message")
    expect(summarize("exec", { raw: `tools.send_message({ target: "reviewer", message: "${message}" })` }))
      .toBe("reviewer · Encrypted message")
  })
})

describe("waits, watches and notices", () => {
  it.each([
    ["Monitor", { description: "Build logs", command: "tail -f build.log", timeout_ms: 1000 }, "Watch", "Build logs"],
    ["Monitor", { ws: { url: "wss://example.test/feed" } }, "Watch", "wss://example.test/feed"],
    ["sleep", { duration_ms: 240_000 }, "Sleep", "4m"],
    ["clock.sleep", { duration_ms: 45_000 }, "Sleep", "45s"],
    ["wait", { cell_id: "g5:217", yield_time_ms: 10_000 }, "Wait for tools", ""],
    ["collaboration.wait_agent", { timeout_ms: 300_000 }, "Wait for agents", "up to 5m"],
    ["collaboration.wait_agent", { ids: ["a", "b"], timeout_ms: 300_000 }, "Wait for agents", "a · +1 more"],
    ["list_agent_models", {}, "List agent models", ""],
    ["ScheduleWakeup", { delaySeconds: 1200, reason: "watching CI" }, "Schedule wakeup", "in 20m · watching CI"],
    ["ScheduleWakeup", { stop: true }, "Schedule wakeup", "cancelled"],
    ["PushNotification", { message: "Build is green" }, "Send notification", "Build is green"],
    ["ExitWorktree", { action: "remove", discard_changes: true }, "Exit worktree", "and removed it"],
    ["ReadMcpResourceTool", { server: "docs", uri: "notes://release" }, "Read MCP resource", "docs · notes://release"],
    ["Artifact", { action: "list", search: "release notes" }, "Artifact", "list · release notes"],
  ])("presents %s %j", (name, input, label, summary) => {
    expect(getToolPresentation({ name, input })).toMatchObject({ label, summary })
  })
})

describe("command display", () => {
  it("preserves string commands and argv boundaries", () => {
    expect(getCommandText({ cmd: "bun run test && bun run lint" })).toBe("bun run test && bun run lint")
    expect(getCommandText({ command: ["git", "show", "HEAD:src/a b.ts"] })).toBe("git show 'HEAD:src/a b.ts'")
    expect(getCommandText({ command: ["echo", "", "it's", "$(whoami)"] })).toBe(`echo '' 'it'"'"'s' '$(whoami)'`)
    expect(getCommandText({ command: ["git", 5] })).toBe("")
    expect(summarize("Bash", { command: ["git", "show", "HEAD:src/a b.ts"] })).toBe("git show 'HEAD:src/a b.ts'")
  })
})

// Inputs below are trimmed copies of real tool calls in ~/.claude/projects
// transcripts, so the field names are the ones Claude Code actually writes.
describe("getToolSummary — task and agent-mail tools", () => {
  it("SendMessage: leads with the recipient and the sender's own summary", () => {
    expect(summarize("SendMessage", {
      to: "certified-status-fix",
      summary: "Fixed the type error you flagged",
      message: "Good catch — that was mine.",
      type: "message",
      recipient: "certified-status-fix",
      content: "Good catch — that was mine.",
    })).toBe("certified-status-fix · Fixed the type error you flagged")
  })

  it("SendMessage: falls back to the message when no summary was given", () => {
    expect(summarize("SendMessage", { to: "reviewer", message: "Ready for a\nsecond look" }))
      .toBe("reviewer · Ready for a second look")
  })

  it("ListAgents: stays empty — the tool name is the whole story", () => {
    expect(summarize("ListAgents", {})).toBe("")
  })

  it("TaskList: stays empty — the tool name is the whole story", () => {
    expect(summarize("TaskList", {})).toBe("")
  })

  it("TaskCreate: returns the subject", () => {
    expect(summarize("TaskCreate", {
      subject: "Audit SRP + homepage code (4 parallel agents)",
      description: "Four read-only audit agents…",
      activeForm: "Auditing SRP + homepage code",
    })).toBe("Audit SRP + homepage code (4 parallel agents)")
  })

  it("TaskUpdate: points the task id at its new status", () => {
    expect(summarize("TaskUpdate", { taskId: "1", status: "in_progress" })).toBe("1 → in_progress")
  })

  it("TaskUpdate: names the blockers when the update only adds them", () => {
    expect(summarize("TaskUpdate", { taskId: "3", addBlockedBy: ["1", "2"] })).toBe("3 → blocked by 1, 2")
  })

  it("TaskUpdate: falls back to the bare task id", () => {
    expect(summarize("TaskUpdate", { taskId: "3", owner: "reviewer" })).toBe("3")
  })

  it("TaskOutput: returns the task id, ignoring the polling knobs", () => {
    expect(summarize("TaskOutput", { task_id: "a18780353d2535ba0", block: true, timeout: 180000 }))
      .toBe("a18780353d2535ba0")
  })

  it("TaskStop: returns the task id", () => {
    expect(summarize("TaskStop", { task_id: "bxwzjea37" })).toBe("bxwzjea37")
  })
})

describe("getToolSummary — schema-driven payloads", () => {
  it("StructuredOutput: prefers the payload's own summary", () => {
    expect(summarize("StructuredOutput", {
      area: "auth",
      summary: "Two surfaces share one session cookie",
      keyTypes: [],
    })).toBe("Two surfaces share one session cookie")
  })

  it("StructuredOutput: falls back to the verdict when there is no summary", () => {
    expect(summarize("StructuredOutput", {
      refuted: true,
      verdict: "PARTIALLY_TRUE",
      checkedHow: "Re-ran every count with jsdom…",
    })).toBe("PARTIALLY_TRUE")
  })

  it("StructuredOutput: counts the collection when the payload is a list", () => {
    expect(summarize("StructuredOutput", { findings: [{ id: "a" }, { id: "b" }] })).toBe("2 findings")
  })

  it("StructuredOutput: singularises a count of one", () => {
    expect(summarize("StructuredOutput", { verdicts: [{ id: "a" }] })).toBe("1 verdict")
  })

  it("ReportFindings: counts the findings", () => {
    expect(summarize("ReportFindings", { findings: [{}, {}, {}] })).toBe("3 findings")
  })

  it("LSP: keeps the leading string rather than inventing a field name", () => {
    expect(summarize("LSP", { action: "definition", file: "src/a.ts" })).toBe("definition")
  })

  it("summarizes feedback drafts and artifact operations", () => {
    expect(summarize("SendFeedback", { type: "bug", title: "Lost tool output", details: "Detailed report" })).toBe("Lost tool output")
    expect(summarize("Artifact", { action: "upload_asset", url: "https://claude.ai/public/artifacts/demo", file_path: "/tmp/chart.png" })).toBe("upload_asset · /tmp/chart.png")
  })

  it("Artifact: stays empty when nothing in the payload reads as a gist", () => {
    expect(summarize("Artifact", { action: "upload_asset", url: "https://claude.ai/artifact/demo", file_paths: ["/tmp/a.png", "/tmp/b.png"] })).toBe("upload_asset · 2 files")
    expect(summarize("Artifact", { action: "pin", url: "https://claude.ai/artifact/demo" })).toBe("pin · https://claude.ai/artifact/demo")
    expect(summarize("Artifact", { version: 3 })).toBe("")
  })
})

describe("getToolSummary — Workflow", () => {
  it("names the workflow from its script meta", () => {
    expect(summarize("Workflow", {
      script: "export const meta = {\n  name: 'honestcms-cross-service-audit',\n  description: 'Map the topology',\n}\n\nconst REPO = '/x'\n",
    })).toBe("honestcms-cross-service-audit")
  })

  it("prefers an explicit description", () => {
    expect(summarize("Workflow", { description: "Audit the payments service", script: "export const meta = { name: 'audit' }" }))
      .toBe("Audit the payments service")
  })

  it("falls back to the script path", () => {
    expect(summarize("Workflow", { scriptPath: "/x/y/review-changes.ts", resumeFromRunId: "run_1" }))
      .toBe("/x/y/review-changes.ts")
  })
})
