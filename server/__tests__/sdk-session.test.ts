// @vitest-environment node
import { hasOutdatedConnections } from "../agents/launchConnections"
import type { AgentConnections } from "../connections/launches"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"

/**
 * Tests for the Claude Agent SDK session lifecycle, with a focus on
 * confirming that when the user changes `effort` / `model` / `mcpConfig`
 * between turns (or mid-turn), the NEXT spawned query actually picks
 * up the new values.
 *
 * We mock `@anthropic-ai/claude-agent-sdk`'s `query` so we can capture
 * the Options object each time the SDK is invoked.
 */

// ── Query mock ──────────────────────────────────────────────────────
// Capture every call to `query` with its options, and expose a Query
// handle whose lifecycle we can drive manually.

interface CapturedCall {
  prompt: unknown
  options: {
    model?: string
    effort?: string
    resume?: string
    settings?: unknown
    mcpServers?: unknown
    mcpServersDelivery?: "argv" | "initialize"
    askWhenAutoModeCannotCheck?: boolean
    stderr?: (data: string) => void
    canUseTool?: (
      toolName: string,
      input: Record<string, unknown>,
      options: { toolUseID: string; signal?: AbortSignal; defaultToNo?: boolean; suppressAlwaysAllowRule?: boolean; autoModeUnchecked?: true; suggestions?: Array<Record<string, unknown>>; matchedAskRule?: { source: string; toolName: string; ruleContent?: string } },
    ) => Promise<unknown>
    onElicitation?: (
      request: Record<string, unknown>,
      options: { signal: AbortSignal; requestId: string },
    ) => Promise<unknown>
    onUserDialog?: (
      request: { dialogKind: string; payload: Record<string, unknown>; toolUseID?: string },
      options: { signal: AbortSignal; requestId: string },
    ) => Promise<unknown>
    supportedDialogKinds?: string[]
    env?: NodeJS.ProcessEnv
    plugins?: { type: string; path: string }[]
    systemPrompt?: { type: string; preset: string; append?: string }
    hooks?: { PreToolUse?: { matcher?: string; hooks: unknown[] }[]; UserPromptSubmit?: { timeout?: number; hooks: Array<(input: { cwd: string }) => Promise<{ continue?: boolean } | undefined>> }[]; SessionStart?: unknown; WorktreeCreate?: unknown }
  }
  // Resolves once the session finishes its turn (emits a `result` msg
  // and closes the iterator). Used to wait between turns in tests.
  completed: Promise<void>
}

const captured: CapturedCall[] = []

let applyFlagSettingsSpy: ReturnType<typeof vi.fn> | null = null
let setModelSpy: ReturnType<typeof vi.fn> | null = null
let setPermissionModeSpy: ReturnType<typeof vi.fn> | null = null
let setMcpServersSpy: ReturnType<typeof vi.fn> | null = null
let streamInputSpy: ReturnType<typeof vi.fn> | null = null

// When set, the next query's generator yields these messages instead of the
// default one-assistant-one-result exchange.
let scriptedMessages: unknown[] | null = null

// When set, the next query emits this stderr (via the options.stderr callback)
// and then throws scriptedError, modeling a CLI spawn/exit failure.
let scriptedStderr: string | null = null
let scriptedError: Error | null = null
let queryFailure: Error | null = null
let holdQueryOpen = false
let releaseHeldQuery: (() => void) | null = null
let holdQueryAfterMessages = false
let releaseQueryAfterMessages: (() => void) | null = null

// When set, the next query behaves like the CLI: it reads each prompt, runs the
// UserPromptSubmit hooks with the session's cwd (a `--worktree` session's
// worktree) and only then starts the turn. It never calls a SessionStart callback.
interface NativeCli { cwd: string; runsHooks: boolean; turnsStarted: number; results: number; releaseTurn: (() => void) | null }
let nativeCli: NativeCli | null = null

async function* nativeCliTurns(cli: NativeCli, prompt: AsyncIterable<unknown>, options: CapturedCall["options"]) {
  for await (const _input of prompt) {
    let stopped = false
    for (const matcher of cli.runsHooks ? options.hooks?.UserPromptSubmit ?? [] : []) {
      for (const hook of matcher.hooks) if ((await hook({ cwd: cli.cwd }))?.continue === false) stopped = true
    }
    if (stopped) {
      yield { type: "result", is_error: false, result: "Operation stopped by hook" }
      continue
    }
    yield { type: "system", subtype: "init", cwd: cli.cwd }
    cli.turnsStarted++
    yield { type: "assistant", message: { content: [] } }
    await new Promise<void>((resolve) => { cli.releaseTurn = resolve })
    cli.results++
    yield { type: "result", is_error: false }
  }
}

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  return {
    query: (args: { prompt: unknown; options: CapturedCall["options"] }) => {
      if (queryFailure) throw queryFailure
      let resolveCompleted: () => void = () => {}
      const completed = new Promise<void>((r) => {
        resolveCompleted = r
      })
      captured.push({ prompt: args.prompt, options: args.options, completed })

      // Build an async generator that yields one assistant msg, one result,
      // then closes. This models a normal one-turn exchange.
      applyFlagSettingsSpy = vi.fn().mockResolvedValue(undefined)
      setModelSpy = vi.fn().mockResolvedValue(undefined)
      // The CLI answers with the mode it applied.
      setPermissionModeSpy = vi.fn().mockImplementation(async (mode: string) => ({ mode }))
      setMcpServersSpy = vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} })
      streamInputSpy = vi.fn().mockResolvedValue(undefined)

      async function* gen() {
        if (nativeCli) {
          yield* nativeCliTurns(nativeCli, args.prompt as AsyncIterable<unknown>, args.options)
          resolveCompleted()
          return
        }
        if (holdQueryOpen) {
          await new Promise<void>((resolve) => { releaseHeldQuery = resolve })
        }
        if (scriptedError) {
          // Scripted messages come first, as a CLI that answers and then exits non-zero.
          for (const m of scriptedMessages ?? []) yield m
          if (scriptedStderr) args.options.stderr?.(scriptedStderr)
          const err = scriptedError
          resolveCompleted()
          throw err
        }
        const msgs = scriptedMessages ?? [
          { type: "assistant", message: { content: [] } },
          { type: "result", is_error: false },
        ]
        for (const m of msgs) yield m
        if (holdQueryAfterMessages) {
          await new Promise<void>((resolve) => { releaseQueryAfterMessages = resolve })
        }
        resolveCompleted()
      }
      const iter = gen() as AsyncGenerator<unknown> & {
        applyFlagSettings?: typeof applyFlagSettingsSpy
        setModel?: typeof setModelSpy
        streamInput: ReturnType<typeof vi.fn>
        interrupt: ReturnType<typeof vi.fn>
        setPermissionMode: ReturnType<typeof vi.fn>
        setMcpServers: ReturnType<typeof vi.fn>
        stopTask: ReturnType<typeof vi.fn>
        backgroundTasks: ReturnType<typeof vi.fn>
        rewindFiles: ReturnType<typeof vi.fn>
        close: ReturnType<typeof vi.fn>
      }
      iter.applyFlagSettings = applyFlagSettingsSpy
      iter.setModel = setModelSpy
      iter.streamInput = streamInputSpy
      iter.interrupt = vi.fn().mockResolvedValue(undefined)
      iter.setPermissionMode = setPermissionModeSpy
      iter.setMcpServers = setMcpServersSpy
      iter.stopTask = vi.fn().mockResolvedValue(undefined)
      iter.backgroundTasks = vi.fn().mockResolvedValue(true)
      iter.rewindFiles = vi.fn().mockResolvedValue({ canRewind: true })
      iter.close = vi.fn()
      return iter
    },
  }
})

const failureLog = vi.hoisted(() => ({ logAgentFailure: vi.fn() }))
vi.mock("../agents/failureLog", () => failureLog)
const codeMode = vi.hoisted(() => ({ settings: {} as { env?: Record<string, string> } }))
vi.mock("../agents/codeModeSettings", () => ({ codeModeSettings: () => codeMode.settings }))
const connections = vi.hoisted(() => ({ forAgent: (): AgentConnections | null => null }))
vi.mock("../connections/launches", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connections/launches")>(),
  connectionsForAgent: () => connections.forAgent(),
}))
// claudeRuntime.start refuses to spawn without a Claude binary on this machine,
// and CI runners do not all have one; the worktree tests below supply one.
const delivery = vi.hoisted(() => ({ onCommandLine: false }))
const claudeBinary = vi.hoisted(() => ({ path: undefined as string | undefined }))
vi.mock("../agents/claudeExecutable", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/claudeExecutable")>()
  return {
    ...actual,
    claudeCliPath: () => claudeBinary.path ?? actual.claudeCliPath(),
    claudeLaunchOptions: () => ({ ...actual.claudeLaunchOptions(), mcpServersDelivery: delivery.onCommandLine ? "argv" : "initialize" }),
  }
})

// subagentWatcher pulls in fs — stub it out
vi.mock("../subagentWatcher", () => ({
  watchSubagents: vi.fn(() => ({ close: vi.fn(), rescan: vi.fn() })),
}))

// Stream bus — spy on the wiring without exercising the real throttling
vi.mock("../lib/streamBus", () => ({
  publish: vi.fn(),
  publishCompleteMessage: vi.fn(),
  completeMessage: vi.fn(),
  publishError: vi.fn(),
  publishAgentProgress: vi.fn(),
  publishPromptSuggestion: vi.fn(),
  publishCompacting: vi.fn(),
  publishSessionConfig: vi.fn(),
  publishSignInEnd: vi.fn(),
  clear: vi.fn(),
  getSnapshot: vi.fn(() => null),
  subscribe: vi.fn(() => () => {}),
}))

// The session's stored config, which a mode the CLI reports is written to.
const storedConfigs = vi.hoisted(() => new Map<string, Record<string, unknown>>())
vi.mock("../lib/sessionConfigStore", () => ({
  sessionConfigKey: (sessionId: string) => `${sessionId}.jsonl`,
  updateSessionConfig: vi.fn(async (key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
    const before = storedConfigs.get(key) ?? {}
    const config = { ...before, ...change(before) }
    storedConfigs.set(key, config)
    return { before, config, changed: Object.keys(config).filter((field) => config[field] !== before[field]) }
  }),
}))

// Lazy import after mocks are in place
async function loadModule() {
  return await import("../sdk-session")
}

// Wait for a condition to be true. The mock generator runs synchronously
// in the same microtask, so one awaited tick is usually enough.
async function waitUntil(cond: () => boolean, maxTicks = 50) {
  for (let i = 0; i < maxTicks; i++) {
    if (cond()) return
    await Promise.resolve()
  }
  throw new Error("waitUntil timed out")
}

// The query env is built from the managed browser tree, so every test in this
// file reads a temp one rather than the developer's.
let browserRoot = ""
let previousBrowserHome: string | undefined

beforeEach(() => {
  previousBrowserHome = process.env.COGPIT_BROWSER_HOME
  browserRoot = mkdtempSync(join(tmpdir(), "cogpit-sdk-browser-"))
  process.env.COGPIT_BROWSER_HOME = join(browserRoot, "browser")
  captured.length = 0
  applyFlagSettingsSpy = null
  setModelSpy = null
  setPermissionModeSpy = null
  setMcpServersSpy = null
  streamInputSpy = null
  scriptedMessages = null
  scriptedStderr = null
  scriptedError = null
  queryFailure = null
  holdQueryOpen = false
  releaseHeldQuery = null
  holdQueryAfterMessages = false
  releaseQueryAfterMessages = null
  nativeCli = null
  storedConfigs.clear()
  vi.clearAllMocks()
})

afterEach(async () => {
  const { cleanupAllSDKSessions } = await loadModule()
  cleanupAllSDKSessions()
  if (previousBrowserHome === undefined) delete process.env.COGPIT_BROWSER_HOME
  else process.env.COGPIT_BROWSER_HOME = previousBrowserHome
  rmSync(browserRoot, { recursive: true, force: true })
})

describe("sdk-session browser support", () => {
  it.each([false, true])("interrupts plugin skill preparation before a query is dispatched (resumed=%s)", async resumed => {
    const sdk = await loadModule()
    const id = "interrupted-plugin-skill"
    let state = resumed ? sdk.createSDKSession({ sessionId: id, cwd: "/tmp", message: "initial" }) : null
    if (state) await waitUntil(() => !state!.running && !state!.activeQuery)
    const before = captured.length
    let release!: (text: string) => void
    const { registerPluginSkills } = await import("../plugins/skillContext")
    const unregister = registerPluginSkills(() => new Promise(resolve => { release = resolve }))
    try {
      state = resumed ? sdk.sendSDKMessage(id, "must not start")! : sdk.createSDKSession({ sessionId: id, cwd: "/tmp", message: "must not start" })
      await waitUntil(() => !!release)
      const onResult = vi.fn()
      state.onResult = onResult
      const observer = sdk.observeSDKResult(state)
      expect(state.pluginSkillLoading).toBe(true)
      expect(await sdk.interruptSDKTurn(id)).toBe(true)
      expect(await observer.completion).toMatchObject({ is_error: true, result: "Turn interrupted" })
      expect(state.abort?.signal.aborted).toBe(true)
      expect(state.running).toBe(false)
      expect(state.pluginSkillLoading).toBe(false)
      expect(onResult).toHaveBeenCalledOnce()
      unregister()
      sdk.sendSDKMessage(id, "after interruption")
      release("Old instructions must not start the old prompt")
      await waitUntil(() => !state!.running)
      expect(captured).toHaveLength(before + 1)
    } finally { release?.(""); unregister() }
  })
  it("reports synchronous SDK startup failures after skill loading and releases its pending result", async () => {
    const sdk = await loadModule()
    const { registerPluginSkills } = await import("../plugins/skillContext")
    const unregister = registerPluginSkills(async () => "Plugin instructions")
    try {
      queryFailure = new Error("Fixture SDK startup failed")
      const state = sdk.createSDKSession({ sessionId: "failed-plugin-start", cwd: "/tmp", message: "hi" })
      const onResult = vi.fn()
      state.onResult = onResult
      const observer = sdk.observeSDKResult(state)
      expect(await observer.completion).toMatchObject({ is_error: true, result: expect.stringContaining("Fixture SDK startup failed") })
      expect(onResult).toHaveBeenCalledOnce()
      expect(state.running).toBe(false)
      expect(state.messageStream).toBeNull()
      expect(state.pluginSkillLoading).toBe(false)
    } finally { unregister() }
  })
  it("adds workspace-scoped plugin skill instructions to a new query", async () => {
    const { registerPluginSkills } = await import("../plugins/skillContext")
    const unregister = registerPluginSkills(async cwd => `Speech skill for ${cwd}`)
    try {
      const { createSDKSession } = await loadModule()
      createSDKSession({ sessionId: "plugin-skill", cwd: "/tmp", message: "hi" })
      await waitUntil(() => captured.length === 1)
      expect(captured[0].options.systemPrompt?.append).toContain("Speech skill for /tmp")
    } finally { unregister() }
  })
  it("puts the shim first on PATH and passes no skills plugin", async () => {
    const { binDir } = await import("../browser/paths")
    const { ensureShim } = await import("../browser/shim")
    ensureShim("/usr/local/bin/agent-browser")

    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "browser-env", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const { env, plugins } = captured[0].options
    expect(env!.PATH!.split(delimiter)[0]).toBe(binDir())
    expect(env!.COGPIT_SESSION_ID).toBe("browser-env")
    expect(plugins).toBeUndefined()
  })

  it("holds the first prompt in the native cwd without replacing WorktreeCreate hooks", async () => {
    holdQueryOpen = true
    const { createSDKSession, stopSDKSession } = await loadModule()
    let release!: () => void
    const gate = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    createSDKSession({ sessionId: "setup-gated", cwd: "/project", worktreeName: "custom", message: "First prompt", beforeFirstTurn: gate })
    const hooks = captured[0].options.hooks!
    expect(hooks.WorktreeCreate).toBeUndefined()
    const hook = hooks.UserPromptSubmit![0].hooks[0]
    let finished = false
    const running = hook({ cwd: "/custom/native/worktree" }).then((value) => { finished = true; return value })
    expect(gate).toHaveBeenCalledWith({ sessionId: "setup-gated", cwd: "/custom/native/worktree" })
    await Promise.resolve(); expect(finished).toBe(false)
    release(); expect(await running).toEqual({})
    await hook({ cwd: "/custom/native/worktree" })
    expect(gate).toHaveBeenCalledOnce()
    stopSDKSession("setup-gated"); releaseHeldQuery?.()
  })

  it("blocks rather than ignoring a rejected readiness hook", async () => {
    holdQueryOpen = true
    const { createSDKSession, stopSDKSession } = await loadModule()
    const failed = vi.fn()
    createSDKSession({ sessionId: "setup-refused", cwd: "/project", message: "Never send", beforeFirstTurn: async () => { throw new Error("setup refused") }, onStartupError: failed })
    expect(await captured[0].options.hooks!.UserPromptSubmit![0].hooks[0]({ cwd: "/project" })).toMatchObject({ continue: false, decision: "block" })
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: "setup refused" }))
    stopSDKSession("setup-refused"); releaseHeldQuery?.()
  })

  it("tells every agent about the panel and hooks a subagent's browser calls", async () => {
    const { BROWSER_CONTEXT_APPEND, BROWSER_HOOK_TOOL, browserPreToolUseHook } =
      await import("../browser/agentContext")
    const { REPLY_CONTEXT_APPEND } = await import("../agents/replyContext")
    const { ensureShim } = await import("../browser/shim")
    ensureShim("/usr/local/bin/agent-browser")

    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "browser-context", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const { systemPrompt, hooks } = captured[0].options
    expect(systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: `${REPLY_CONTEXT_APPEND}\n\n${BROWSER_CONTEXT_APPEND}` })
    expect(hooks!.PreToolUse).toEqual([{ matcher: BROWSER_HOOK_TOOL, hooks: [browserPreToolUseHook] }])
  })

  it("leaves PATH and plugins alone when the browser tree is not installed", async () => {
    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "browser-absent", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const { env, plugins, systemPrompt, hooks } = captured[0].options
    expect(env!.PATH).toBe(process.env.PATH)
    expect(env!.COGPIT_SESSION_ID).toBe("browser-absent")
    expect(plugins).toBeUndefined()
    const { REPLY_CONTEXT_APPEND } = await import("../agents/replyContext")
    expect(systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: REPLY_CONTEXT_APPEND })
    expect(hooks).toBeUndefined()
  })
})

describe("sdk-session error reporting", () => {
  it("appends captured CLI stderr to the error result", async () => {
    const { createSDKSession } = await loadModule()
    scriptedStderr = "claude: error while loading shared libraries: libfoo.so: cannot open"
    scriptedError = new Error("Claude Code process exited with code 1")

    const state = createSDKSession({
      sessionId: "err1",
      cwd: "/tmp",
      message: "hi",
    })
    let result: Record<string, unknown> | null = null
    state.onResult = (msg) => { result = msg }

    await waitUntil(() => result !== null)
    expect(result!.is_error).toBe(true)
    expect(String(result!.result)).toContain("exited with code 1")
    expect(String(result!.result)).toContain("libfoo.so: cannot open")
  })

  it("does not duplicate stderr already present in the error message", async () => {
    const { createSDKSession } = await loadModule()
    scriptedStderr = "boom"
    scriptedError = new Error("failed: boom")

    const state = createSDKSession({
      sessionId: "err2",
      cwd: "/tmp",
      message: "hi",
    })
    let result: Record<string, unknown> | null = null
    state.onResult = (msg) => { result = msg }

    await waitUntil(() => result !== null)
    expect(String(result!.result)).toBe("Error: failed: boom")
  })
})

describe("sdk-session AskUserQuestion handling", () => {
  it("resolves the blocked tool with answers keyed by question text", async () => {
    const { createSDKSession, resolveUserQuestion, sdkSessions } = await loadModule()
    createSDKSession({ sessionId: "question-1", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const input = {
      questions: [{ question: "Which option?", options: [{ label: "A" }, { label: "B" }] }],
    }
    const resultPromise = captured[0].options.canUseTool!("AskUserQuestion", input, {
      toolUseID: "tool-question-1",
    })

    expect(sdkSessions.get("question-1")?.pendingUserQuestions.size).toBe(1)
    expect(resolveUserQuestion("question-1", "tool-question-1", { "Which option?": "B" }))
      .toEqual({ found: true })
    await expect(resultPromise).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which option?": "B" } },
    })
    expect(sdkSessions.get("question-1")?.pendingUserQuestions.size).toBe(0)
  })

  it("exposes blocked questions for a dashboard, stripping option previews", async () => {
    const { createSDKSession, getSDKUserQuestions, listUserQuestionSessionIds } = await loadModule()
    createSDKSession({ sessionId: "question-list", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    void captured[0].options.canUseTool!("AskUserQuestion", {
      questions: [{
        question: "Pick a layout",
        header: "Layout",
        multiSelect: true,
        options: [
          { label: "Grid", description: "Cards in a grid", preview: "x".repeat(5000) },
          { label: "List", description: "One per row" },
          { label: "" },
        ],
      }],
    }, { toolUseID: "tool-list-1" })

    expect(listUserQuestionSessionIds()).toContain("question-list")
    const [pending] = getSDKUserQuestions("question-list")
    expect(pending.toolUseId).toBe("tool-list-1")
    expect(pending.askedAt).toBeGreaterThan(0)
    expect(pending.questions).toEqual([{
      question: "Pick a layout",
      header: "Layout",
      multiSelect: true,
      options: [
        // The preview itself is dropped: it can run to kilobytes and this list
        // is polled app-wide. Only its existence survives.
        { label: "Grid", description: "Cards in a grid", hasPreview: true },
        { label: "List", description: "One per row", hasPreview: false },
      ],
    }])
  })

  it("reports no blocked questions for an unknown session", async () => {
    const { getSDKUserQuestions } = await loadModule()
    expect(getSDKUserQuestions("nope")).toEqual([])
  })

  it("registers canUseTool in bypassPermissions mode and still blocks AskUserQuestion", async () => {
    // Regression: canUseTool used to be omitted in bypass mode, so the CLI
    // errored AskUserQuestion instantly ("Answer questions?") and the
    // dashboard showed a dead question bar that swallowed all input.
    const { createSDKSession, resolveUserQuestion, sdkSessions } = await loadModule()
    createSDKSession({
      sessionId: "question-bypass",
      cwd: "/tmp",
      message: "hi",
      permissionMode: "bypassPermissions",
    })
    await waitUntil(() => captured.length === 1)

    expect(captured[0].options.canUseTool).toBeDefined()

    const input = {
      questions: [{ question: "Which option?", options: [{ label: "A" }, { label: "B" }] }],
    }
    const resultPromise = captured[0].options.canUseTool!("AskUserQuestion", input, {
      toolUseID: "tool-question-bypass",
    })

    expect(sdkSessions.get("question-bypass")?.pendingUserQuestions.size).toBe(1)
    expect(resolveUserQuestion("question-bypass", "tool-question-bypass", { "Which option?": "A" }))
      .toEqual({ found: true })
    await expect(resultPromise).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which option?": "A" } },
    })
  })

  it.each(["bypassPermissions", "default"])("honors request-specific approval restrictions in %s mode", async (permissionMode) => {
    holdQueryOpen = true
    const { createSDKSession, resolvePermission, getSDKPermissions } = await loadModule()
    createSDKSession({ sessionId: "restricted-approval", message: "Test", cwd: "/tmp", permissionMode })
    await waitUntil(() => captured.length > 0)
    const canUseTool = captured[0].options.canUseTool!
    const result = canUseTool("Artifact", { url: "https://claude.ai/public/artifacts/example" }, {
      toolUseID: "restricted",
      defaultToNo: true,
      suppressAlwaysAllowRule: true,
      suggestions: [{ type: "addRules", rules: [{ toolName: "Artifact" }], behavior: "allow", destination: "session" }],
    })
    expect(getSDKPermissions("restricted-approval")[0]).toMatchObject({ defaultToNo: true, suppressAlwaysAllowRule: true })
    resolvePermission("restricted-approval", "restricted", "allow_always")
    expect(await result).toEqual({ behavior: "allow", updatedInput: { url: "https://claude.ai/public/artifacts/example" } })

    const next = canUseTool("Artifact", {}, { toolUseID: "next", suppressAlwaysAllowRule: true })
    expect(getSDKPermissions("restricted-approval")).toHaveLength(1)
    resolvePermission("restricted-approval", "next", "deny")
    expect(await next).toMatchObject({ behavior: "deny" })
  })

  it("asks a person about a call auto mode could not check, for that call alone", async () => {
    const { createSDKSession, getSDKPermissions, resolvePermission } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "unchecked", cwd: "/tmp", message: "hi", permissionMode: "auto" })
    await waitUntil(() => captured.length === 1)
    expect(captured[0].options.askWhenAutoModeCannotCheck).toBe(true)

    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }]
    const result = captured[0].options.canUseTool!("Bash", { command: "ls" }, { toolUseID: "ask", autoModeUnchecked: true, suggestions })
    expect(getSDKPermissions("unchecked")[0]).toMatchObject({ autoModeUnchecked: true })
    resolvePermission("unchecked", "ask", "allow_always")
    await expect(result).resolves.toEqual({ behavior: "allow", updatedInput: { command: "ls" } })
    releaseHeldQuery?.()
  })

  it("shows an ask it cannot answer in bypassPermissions mode to the user", async () => {
    // 2.1.323+ asks a person for some calls even in bypass mode (the MCP
    // sign-in confirmation among them), without marking them in any way.
    const { createSDKSession, getSDKPermissions, resolvePermission } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "bypass-ask", cwd: "/tmp", message: "hi", permissionMode: "bypassPermissions" })
    await waitUntil(() => captured.length === 1)

    const input = { server: "mail" }
    const result = captured[0].options.canUseTool!("mcp__mail__authenticate", input, { toolUseID: "sign-in" })
    expect(getSDKPermissions("bypass-ask")).toEqual([expect.objectContaining({ requestId: "sign-in", toolName: "mcp__mail__authenticate" })])
    resolvePermission("bypass-ask", "sign-in", "allow")
    await expect(result).resolves.toEqual({ behavior: "allow", updatedInput: input })
    releaseHeldQuery?.()
  })

  it.each([["bypassPermissions", 0], ["default", 1]] as const)("answers a Bash ask itself only with full access (%s)", async (permissionMode, asked) => {
    const { createSDKSession, getSDKPermissions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "bash-ask", cwd: "/tmp", message: "hi", permissionMode })
    await waitUntil(() => captured.length === 1)

    const result = captured[0].options.canUseTool!("Bash", { command: "source ab.sh" }, { toolUseID: "ask", suppressAlwaysAllowRule: true })
    expect(getSDKPermissions("bash-ask")).toHaveLength(asked)
    if (!asked) await expect(result).resolves.toEqual({ behavior: "allow", updatedInput: { command: "source ab.sh" } })
    releaseHeldQuery?.()
  })

  it("always-allow saves only the rule the CLI suggested and never grants a whole tool", async () => {
    const { createSDKSession, getSDKPermissions, resolvePermission } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "always-allow", cwd: "/tmp", message: "hi", permissionMode: "default" })
    await waitUntil(() => captured.length === 1)
    const canUseTool = captured[0].options.canUseTool!
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "git status:*" }], behavior: "allow", destination: "session" }]

    const scoped = canUseTool("Bash", { command: "git status" }, { toolUseID: "scoped", suggestions })
    resolvePermission("always-allow", "scoped", "allow_always")
    await expect(scoped).resolves.toEqual({ behavior: "allow", updatedInput: { command: "git status" }, updatedPermissions: suggestions })

    // No suggestion: "always" is an allow for this call alone, and the next
    // Bash call still asks.
    const unscoped = canUseTool("Bash", { command: "rm -rf build" }, { toolUseID: "unscoped" })
    resolvePermission("always-allow", "unscoped", "allow_always")
    await expect(unscoped).resolves.toEqual({ behavior: "allow", updatedInput: { command: "rm -rf build" } })
    void canUseTool("Bash", { command: "rm -rf dist" }, { toolUseID: "again" })
    expect(getSDKPermissions("always-allow")).toEqual([expect.objectContaining({ requestId: "again" })])
    releaseHeldQuery?.()
  })

  it("offers always-allow only for asks that carry a rule to save", async () => {
    const { offersAlwaysAllow } = await loadModule()
    const suggestions = [{ type: "addRules" as const, rules: [{ toolName: "Bash" }], behavior: "allow" as const, destination: "session" as const }]
    expect(offersAlwaysAllow({ suggestions })).toBe(true)
    expect(offersAlwaysAllow({ suggestions: [] })).toBe(false)
    expect(offersAlwaysAllow({})).toBe(false)
    expect(offersAlwaysAllow({ suggestions, suppressAlwaysAllowRule: true })).toBe(false)
    expect(offersAlwaysAllow({ suggestions, autoModeUnchecked: true })).toBe(false)
  })
})

describe("sdk-session turn completion", () => {
  it("binds two queued sends to their own input turns", async () => {
    const { createSDKSession, sdkSessions, sendSDKMessage, observeSDKResult } = await loadModule()
    holdQueryOpen = true
    scriptedMessages = [
      { type: "result", is_error: false, result: "A" },
      { type: "result", is_error: false, result: "B" },
      { type: "result", is_error: false, result: "C" },
    ]
    createSDKSession({ sessionId: "queued-results", cwd: "/tmp", message: "A" })
    await waitUntil(() => releaseHeldQuery !== null)
    const state = sdkSessions.get("queued-results")!
    const second = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "B")
    const third = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "C")
    releaseHeldQuery!()
    expect((await second.completion).result).toBe("B")
    expect((await third.completion).result).toBe("C")
    await captured[0]!.completed
  })
  async function sentUuids(count: number): Promise<string[]> {
    const input = captured[0]!.prompt as AsyncIterator<{ uuid: string }>
    const uuids: string[] = []
    for (let i = 0; i < count; i++) uuids.push((await input.next()).value.uuid)
    return uuids
  }
  const lifecycle = (uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid: uuid, state })

  it("settles a send the running turn took up with that turn's result", async () => {
    const { createSDKSession, sdkSessions, sendSDKMessage, observeSDKResult } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "taken-send", cwd: "/tmp", message: "A" })
    await waitUntil(() => releaseHeldQuery !== null)
    const state = sdkSessions.get("taken-send")!
    const joined = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "B")
    const next = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "C")
    const [a, b, c] = await sentUuids(3)
    scriptedMessages = [
      lifecycle(a!, "queued"), lifecycle(a!, "started"), lifecycle(b!, "queued"), lifecycle(c!, "queued"), lifecycle(b!, "started"),
      { type: "result", is_error: false, result: "A+B", queued_turn_count: 1 },
      lifecycle(c!, "started"),
      { type: "result", is_error: false, result: "C", queued_turn_count: 0 },
    ]
    releaseHeldQuery!()
    expect((await joined.completion).result).toBe("A+B")
    expect((await next.completion).result).toBe("C")
    await captured[0]!.completed
  })

  it("writes a send that must not start a turn as one the CLI only folds into running work", async () => {
    const { createSDKSession, sdkSessions, sendSDKMessage } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "notice-send", cwd: "/tmp", message: "A" })
    await waitUntil(() => releaseHeldQuery !== null)
    sendSDKMessage("notice-send", "Crew notice", undefined, undefined, { startsTurn: false })
    sendSDKMessage("notice-send", "Follow-up")
    const input = captured[0]!.prompt as AsyncIterator<Record<string, unknown>>
    const sent = [(await input.next()).value, (await input.next()).value, (await input.next()).value]
    expect(sent.map((message) => message.shouldQuery)).toEqual([undefined, false, undefined])
    expect(sdkSessions.get("notice-send")).toBeDefined()
    releaseHeldQuery!()
    await captured[0]!.completed
  })

  it("does not settle a send with a result the CLI produced before taking it up", async () => {
    const { createSDKSession, sdkSessions, sendSDKMessage, observeSDKResult } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "late-send", cwd: "/tmp", message: "A" })
    await waitUntil(() => releaseHeldQuery !== null)
    const state = sdkSessions.get("late-send")!
    const late = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "B")
    const [a, b] = await sentUuids(2)
    scriptedMessages = [
      lifecycle(a!, "queued"), lifecycle(a!, "started"),
      { type: "result", is_error: false, result: "A", queued_turn_count: 0 },
      lifecycle(b!, "queued"), lifecycle(b!, "started"),
      { type: "result", is_error: false, result: "B", queued_turn_count: 0 },
    ]
    releaseHeldQuery!()
    expect((await late.completion).result).toBe("B")
    await captured[0]!.completed
  })

  it("without lifecycle reports, settles a send the running turn absorbed instead of waiting for the next turn", async () => {
    const { createSDKSession, sdkSessions, sendSDKMessage, observeSDKResult } = await loadModule()
    holdQueryOpen = true
    scriptedMessages = [
      { type: "result", is_error: false, result: "A+B", queued_turn_count: 1 },
      { type: "result", is_error: false, result: "C", queued_turn_count: 0 },
    ]
    createSDKSession({ sessionId: "absorbed-send", cwd: "/tmp", message: "A" })
    await waitUntil(() => releaseHeldQuery !== null)
    const state = sdkSessions.get("absorbed-send")!
    const absorbed = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "B")
    const queued = observeSDKResult(state)
    sendSDKMessage(state.sessionId, "C")
    releaseHeldQuery!()
    expect((await absorbed.completion).result).toBe("A+B")
    expect((await queued.completion).result).toBe("C")
    await captured[0]!.completed
  })
  it("settles a parked onResult when the query ends without emitting a result", async () => {
    // Regression: a query can end without ever yielding a `result` message —
    // Query.close() (used by teardownState/stopSDKSession) ends the iterator
    // cleanly rather than throwing. The finally block cleared `running` but
    // left `onResult` parked, so the HTTP response held open by
    // /api/send-message never ended and the composer stayed "connected"
    // forever.
    const { createSDKSession, sdkSessions } = await loadModule()
    scriptedMessages = [{ type: "assistant", message: { content: [] } }]
    holdQueryAfterMessages = true

    createSDKSession({ sessionId: "no-result", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)
    await waitUntil(() => releaseQueryAfterMessages !== null)

    // Model the send-message route parking the HTTP response on onResult.
    let result: Record<string, unknown> | null = null
    sdkSessions.get("no-result")!.onResult = (msg) => { result = msg }

    releaseQueryAfterMessages!()

    await waitUntil(() => result !== null)
    expect(result!.type).toBe("result")
    expect(result!.is_error).toBe(true)
    expect(sdkSessions.get("no-result")?.running).toBe(false)
    expect(sdkSessions.get("no-result")?.onResult).toBeNull()
  })

  it.each([
    ["running", "a send is still queued to run as the next turn", 1, true],
    ["idle", "no send is queued", 0, false],
  ])("leaves the session %s after a result when %s", async (_, __, queuedTurns, running) => {
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      { type: "assistant", message: { content: [] } },
      { type: "result", is_error: false, queued_turn_count: queuedTurns },
    ]
    holdQueryAfterMessages = true

    const state = createSDKSession({ sessionId: "queued-turns", cwd: "/tmp", message: "hi" })
    await waitUntil(() => releaseQueryAfterMessages !== null)

    expect(state.running).toBe(running)
    releaseQueryAfterMessages!()
  })

  it.each([
    ["running again when the CLI starts a turn of its own", null, true],
    ["idle while only a background agent writes", "toolu_agent", false],
  ])("reads the session %s after a result", async (_, parentToolUseId, running) => {
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      { type: "result", is_error: false, queued_turn_count: 0 },
      { type: "assistant", parent_tool_use_id: parentToolUseId, message: { content: [] } },
    ]
    holdQueryAfterMessages = true

    const state = createSDKSession({ sessionId: "self-started-turn", cwd: "/tmp", message: "hi" })
    await waitUntil(() => releaseQueryAfterMessages !== null)

    expect(state.running).toBe(running)
    releaseQueryAfterMessages!()
  })
})

describe("sdk-session send resilience", () => {
  it("restarts the turn instead of enqueueing into an aborted query", async () => {
    // Regression: the SDK aborts the whole query when a transport write fails
    // (dead CLI), but activeQuery/messageStream stay set until runQuery's
    // finally runs. Sending in that window enqueued into a stream nobody reads
    // — the route answered HTTP 200 and the message vanished, which is why a
    // session "just stops" after a couple of messages.
    const { createSDKSession, sendSDKMessage, sdkSessions } = await loadModule()
    holdQueryAfterMessages = true

    createSDKSession({ sessionId: "aborted-send", cwd: "/tmp", message: "one" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("aborted-send")!
    expect(state.activeQuery).not.toBeNull()
    expect(state.messageStream).not.toBeNull()

    // Model the SDK aborting the query after a failed write to a dead process.
    state.abort!.abort()

    sendSDKMessage("aborted-send", "two", undefined, {})

    await waitUntil(() => captured.length === 2)
    expect(captured[1].options.resume).toBe("aborted-send")
  })

  it("does not wipe the live stream when a superseded query finishes", async () => {
    // resumeSDKSession replaces the state under the same session id. The old
    // state's finally still runs later and used to streamBus.clear() that id,
    // blanking the NEW query's streaming overlay mid-turn.
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, resumeSDKSession, sdkSessions } = await loadModule()
    holdQueryAfterMessages = true

    createSDKSession({ sessionId: "superseded", cwd: "/tmp", message: "one" })
    await waitUntil(() => captured.length === 1)
    await waitUntil(() => releaseQueryAfterMessages !== null)
    const releaseFirst = releaseQueryAfterMessages!
    releaseQueryAfterMessages = null
    const superseded = sdkSessions.get("superseded")!

    // Keep the replacement query parked too, so the only clear() that could
    // land in the assertion window is the superseded state's own finally.
    const fresh = resumeSDKSession({ sessionId: "superseded", cwd: "/tmp", message: "two" })
    await waitUntil(() => captured.length === 2)
    await waitUntil(() => releaseQueryAfterMessages !== null)
    expect(sdkSessions.get("superseded")).toBe(fresh)
    expect(superseded).not.toBe(fresh)

    // Settling onResult is unconditional in the finally, so it is a reliable
    // marker that the superseded query's cleanup actually ran.
    let finallyRan = false
    superseded.onResult = () => { finallyRan = true }

    vi.mocked(streamBus.clear).mockClear()
    releaseFirst()
    await waitUntil(() => finallyRan)

    expect(streamBus.clear).not.toHaveBeenCalled()
  })
})

describe("sdk-session silent turn failures", () => {
  it("reports initialization in the actual worktree while the turn is still running", async () => {
    const { createSDKSession } = await loadModule()
    scriptedMessages = [{ type: "system", subtype: "init", cwd: "/tmp/project/.claude/worktrees/worker" }]
    holdQueryAfterMessages = true
    const state = createSDKSession({ sessionId: "worktree-start", cwd: "/tmp/project", message: "hi" })
    const onInit = vi.fn()
    state.onInit = onInit
    await waitUntil(() => onInit.mock.calls.length > 0)
    expect(state.cwd).toBe("/tmp/project/.claude/worktrees/worker")
    expect(state.running).toBe(true)
    expect(state.onInit).toBeNull()
    releaseQueryAfterMessages?.()
    await captured[0].completed
  })
  it("keeps internal diagnostics out of failed-turn explanations", async () => {
    const { describeErrorResult } = await loadModule()
    const diagnostic = "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"
    expect(describeErrorResult({ errors: [diagnostic] })).toBe("The agent stopped before completing this turn. You can continue the conversation.")
    expect(describeErrorResult({ result: diagnostic })).toBe("The agent stopped before completing this turn. You can continue the conversation.")
    expect(describeErrorResult({ errors: ["The working directory no longer exists.", diagnostic] })).toBe("The working directory no longer exists.")
  })
  it("reports a failed turn over the stream bus when no HTTP response is waiting", async () => {
    // The enqueue path (every message after the first on a live query) answers
    // 200 the moment the message is queued and parks no onResult, so a turn
    // that failed afterwards was dropped on the floor: no error, no new turn.
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [{ type: "result", is_error: true, result: "CLI exited with code 1" }]

    createSDKSession({ sessionId: "silent-fail", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishError).mock.calls.length > 0)
    const [sessionId, message] = vi.mocked(streamBus.publishError).mock.calls[0]
    expect(sessionId).toBe("silent-fail")
    expect(String(message)).toContain("CLI exited with code 1")
  })

  it("reports a failed auto-mode safety check alongside the turn's assistant reply", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, describeErrorResult, observeSDKResult } = await loadModule()
    scriptedMessages = [{
      type: "result",
      subtype: "success",
      is_error: true,
      result: "I described the changes I would make.",
      permission_denials: [{ tool_name: "Edit", tool_use_id: "edit-1", tool_input: {}, auto_mode_unchecked: "no_verdict" }],
    }]

    const state = createSDKSession({ sessionId: "unchecked-action", cwd: "/tmp", message: "hi" })
    const followed = observeSDKResult(state, 1)

    const result = await followed.completion
    const message = "Auto mode could not complete a safety check, so it skipped an action."
    expect(result.result).toBe("I described the changes I would make.")
    expect(describeErrorResult(result)).toBe(message)
    expect(streamBus.publishError).toHaveBeenCalledWith("unchecked-action", message)
  })

  it("says nothing in the chat about a turn that was stopped, then or when the CLI exits", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, observeSDKResult, describeErrorResult } = await loadModule()
    const stopped = { type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"] }
    scriptedMessages = [stopped]
    scriptedError = new Error(`Claude Code returned an error result: ${stopped.errors[0]}`)

    const state = createSDKSession({ sessionId: "stopped-turn", cwd: "/tmp", message: "hi" })
    const followed = observeSDKResult(state, 1)

    expect(describeErrorResult(await followed.completion)).toBe("The agent stopped before completing this turn. You can continue the conversation.")
    await waitUntil(() => state.activeQuery === null)
    expect(streamBus.publishError).not.toHaveBeenCalled()
  })

  it("reports a resumed query's first failure both to the chat and to whoever follows that send", async () => {
    const streamBus = await import("../lib/streamBus")
    const { resumeSDKSession, observeSDKResult } = await loadModule()
    scriptedError = new Error("Claude Code process exited with code 1")

    const state = resumeSDKSession({ sessionId: "resume-crash", cwd: "/tmp", message: "continue" })
    const followed = observeSDKResult(state, 1)

    expect(await followed.completion).toMatchObject({ is_error: true, result: expect.stringContaining("exited with code 1") })
    await waitUntil(() => vi.mocked(streamBus.publishError).mock.calls.length > 0)
    expect(vi.mocked(streamBus.publishError).mock.calls).toEqual([["resume-crash", expect.stringContaining("exited with code 1")]])
  })

  it("reports the listed causes of an error result that carries no result text", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, describeErrorResult } = await loadModule()
    scriptedMessages = [{
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["The working directory /gone no longer exists."],
      startup_failure_reason: "cwd_unavailable",
    }]

    createSDKSession({ sessionId: "startup-fail", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishError).mock.calls.length > 0)
    expect(vi.mocked(streamBus.publishError).mock.calls[0][1]).toBe("The working directory /gone no longer exists.")
    expect(describeErrorResult({ subtype: "error_max_turns", errors: [] })).toBe("Claude returned an error (error_max_turns)")
  })

  it("names the config file and backup of a start refused over an invalid config file", async () => {
    const { describeErrorResult } = await loadModule()
    const cliText = "Configuration error in /Users/me/.claude.json: JSON Parse error: Property name must be a string literal"
    const message = describeErrorResult({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [cliText],
      startup_failure_reason: "config_file_invalid",
      invalid_config_file: { path: "/Users/me/.claude.json", is_global: true, backup_searched: true, backup_path: "/Users/me/.claude/backups/.claude.json.backup.1763400000000" },
    })

    expect(message).toBe([
      "Claude Code can't start: a config file isn't valid JSON.",
      "File: /Users/me/.claude.json",
      "Backup: /Users/me/.claude/backups/.claude.json.backup.1763400000000",
      cliText,
    ].join("\n"))
  })

  it("reports an error result once, described, when the CLI exits after it", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, observeSDKResult } = await loadModule()
    const cliText = "Configuration error in /Users/me/.claude.json: JSON Parse error: Property name must be a string literal"
    const startupFailure = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [cliText],
      startup_failure_reason: "config_file_invalid",
      invalid_config_file: { path: "/Users/me/.claude.json", is_global: true, backup_searched: true, backup_path: "/Users/me/.claude/backups/.claude.json.backup.1" },
    }
    scriptedMessages = [startupFailure]
    // The SDK replaces the exit error with the result's text.
    scriptedError = new Error(`Claude Code returned an error result: ${cliText}`)

    const state = createSDKSession({ sessionId: "result-then-exit", cwd: "/tmp", message: "hi" })
    const followed = observeSDKResult(state, 1)

    expect(await followed.completion).toMatchObject({ is_error: true })
    await waitUntil(() => state.activeQuery === null)
    expect(vi.mocked(streamBus.publishError).mock.calls).toEqual([["result-then-exit", expect.stringMatching(/^Claude Code can't start: a config file isn't valid JSON\.\nFile: \/Users\/me\/\.claude\.json\n/)]])
  })

  it("reports a crash in a later turn as itself, not as an earlier turn's error", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      { type: "system", subtype: "init", cwd: "/tmp", permissionMode: "default" },
      { type: "result", subtype: "success", is_error: true, result: "API Error: 529 Overloaded" },
      { type: "system", subtype: "init", cwd: "/tmp", permissionMode: "default" },
      { type: "assistant", parent_tool_use_id: null, message: { content: [] } },
    ]
    scriptedError = new Error("Claude Code process exited with code 1")

    createSDKSession({ sessionId: "later-crash", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishError).mock.calls.length > 1)
    expect(vi.mocked(streamBus.publishError).mock.calls.at(-1)).toEqual(["later-crash", "Error: Claude Code process exited with code 1"])
  })

  it("reports a thrown query error over the stream bus when nothing is listening", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedError = new Error("spawn failed")

    createSDKSession({ sessionId: "thrown-fail", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishError).mock.calls.length > 0)
    expect(String(vi.mocked(streamBus.publishError).mock.calls[0][1])).toContain("spawn failed")
  })

  it("does not duplicate the error when an HTTP response is already waiting", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    scriptedMessages = [{ type: "result", is_error: true, result: "boom" }]

    createSDKSession({ sessionId: "http-waiting", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    let delivered: Record<string, unknown> | null = null
    sdkSessions.get("http-waiting")!.onResult = (msg) => { delivered = msg }
    releaseHeldQuery!()

    await waitUntil(() => delivered !== null)
    expect(delivered!.is_error).toBe(true)
    expect(streamBus.publishError).not.toHaveBeenCalled()
  })
})

describe("sdk-session progress summaries and prompt suggestions", () => {
  it("asks the CLI for subagent progress summaries and prompt suggestions", async () => {
    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "opts", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const options = captured[0].options as Record<string, unknown>
    expect(options.agentProgressSummaries).toBe(true)
    expect(options.promptSuggestions).toBe(true)
  })

  it("publishes a subagent progress summary keyed by its tool_use id", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task_1",
        tool_use_id: "toolu_7",
        description: "Explore the auth module",
        usage: { total_tokens: 10, tool_uses: 1, duration_ms: 30_000 },
        summary: "Analyzing authentication module",
      },
      { type: "result", is_error: false },
    ]

    createSDKSession({ sessionId: "progress", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishAgentProgress).mock.calls.length > 0)
    expect(vi.mocked(streamBus.publishAgentProgress).mock.calls[0]).toEqual([
      "progress",
      "toolu_7",
      "Analyzing authentication module",
    ])
  })

  it("relays the CLI's compaction status to the stream bus", async () => {
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      { type: "system", subtype: "status", status: "compacting", uuid: "u1", session_id: "compact" },
      { type: "system", subtype: "status", status: null, compact_result: "success", uuid: "u2", session_id: "compact" },
      { type: "result", is_error: false },
    ]

    createSDKSession({ sessionId: "compact", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishCompacting).mock.calls.length >= 2)
    expect(vi.mocked(streamBus.publishCompacting).mock.calls).toEqual([
      ["compact", true],
      ["compact", false],
    ])
  })

  it("ignores a task_progress event with no summary yet", async () => {
    // The first ~30s of a subagent run emit progress with no summary; there is
    // nothing to show, and publishing an empty one would blank a good summary.
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task_1",
        tool_use_id: "toolu_7",
        description: "Explore the auth module",
        usage: { total_tokens: 10, tool_uses: 1, duration_ms: 1_000 },
      },
      { type: "result", is_error: false },
    ]

    createSDKSession({ sessionId: "progress-empty", cwd: "/tmp", message: "hi" })

    await waitUntil(() => captured.length === 1)
    await captured[0].completed
    expect(streamBus.publishAgentProgress).not.toHaveBeenCalled()
  })

  it("publishes a prompt suggestion that arrives after the result message", async () => {
    // The suggestion is emitted after `result`, at which point processSDKEvent
    // has already cleared the bus for this session. Iteration must continue
    // past `result` and the publish must still reach a live subscriber.
    const streamBus = await import("../lib/streamBus")
    const { createSDKSession } = await loadModule()
    scriptedMessages = [
      { type: "result", is_error: false },
      { type: "prompt_suggestion", suggestion: "Run the tests", uuid: "u1", session_id: "suggest" },
    ]

    createSDKSession({ sessionId: "suggest", cwd: "/tmp", message: "hi" })

    await waitUntil(() => vi.mocked(streamBus.publishPromptSuggestion).mock.calls.length > 0)
    expect(vi.mocked(streamBus.publishPromptSuggestion).mock.calls[0]).toEqual([
      "suggest",
      "Run the tests",
    ])
  })
})

describe("sdk-session background agents", () => {
  function tasksChanged(tasks: Array<{ task_id: string; task_type: string; ambient?: boolean }>) {
    return {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: tasks.map((task) => ({ description: task.task_id, ...task })),
    }
  }

  it("counts agents and workflows, not shells or ambient watchers", async () => {
    holdQueryAfterMessages = true
    scriptedMessages = [
      tasksChanged([
        { task_id: "agent-1", task_type: "local_agent" },
        { task_id: "workflow-1", task_type: "local_workflow" },
        { task_id: "remote-1", task_type: "remote_agent" },
        { task_id: "shell-1", task_type: "local_bash" },
        { task_id: "watcher-1", task_type: "local_agent", ambient: true },
        { task_id: "future-1", task_type: "some_new_kind" },
      ]),
      { type: "result", is_error: false },
    ]
    const { createSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "bg-types", cwd: "/tmp", message: "hi" })

    await waitUntil(() => releaseQueryAfterMessages !== null)
    expect([...state.backgroundAgents].sort()).toEqual(["agent-1", "remote-1", "workflow-1"])
    releaseQueryAfterMessages!()
  })

  it("replaces the set with each report rather than adding to it", async () => {
    holdQueryAfterMessages = true
    scriptedMessages = [
      tasksChanged([{ task_id: "agent-1", task_type: "local_agent" }, { task_id: "agent-2", task_type: "local_agent" }]),
      { type: "result", is_error: false },
      tasksChanged([{ task_id: "agent-2", task_type: "local_agent" }]),
    ]
    const { createSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "bg-replace", cwd: "/tmp", message: "hi" })

    await waitUntil(() => releaseQueryAfterMessages !== null)
    expect([...state.backgroundAgents]).toEqual(["agent-2"])
    releaseQueryAfterMessages!()
  })

  it("forgets the agents once the CLI process hosting them ends", async () => {
    holdQueryAfterMessages = true
    scriptedMessages = [
      tasksChanged([{ task_id: "agent-1", task_type: "local_agent" }]),
      { type: "result", is_error: false },
    ]
    const { createSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "bg-exit", cwd: "/tmp", message: "hi" })
    await waitUntil(() => releaseQueryAfterMessages !== null)
    expect(state.backgroundAgents.size).toBe(1)

    releaseQueryAfterMessages!()
    await captured[0].completed
    await waitUntil(() => state.backgroundAgents.size === 0)
  })
})

describe("sdk-session subagent watcher lifecycle", () => {
  it("does not attach a watcher after a query has already completed", async () => {
    const watcherModule = await import("../subagentWatcher")
    const watchSubagents = vi.mocked(watcherModule.watchSubagents)
    const { attachSubagentWatcher, createSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "watch-late", cwd: "/tmp", message: "hi" })

    await captured[0].completed
    await waitUntil(() => !state.running)
    state.jsonlPath = "/tmp/watch-late.jsonl"
    attachSubagentWatcher(state)

    expect(watchSubagents).not.toHaveBeenCalled()
    expect(state.subagentWatcher).toBeNull()
  })

  it("closes the watcher on natural completion and reattaches for the next query", async () => {
    const watcherModule = await import("../subagentWatcher")
    const watchSubagents = vi.mocked(watcherModule.watchSubagents)
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    watchSubagents
      .mockReturnValueOnce({ close: firstClose, rescan: vi.fn() })
      .mockReturnValueOnce({ close: secondClose, rescan: vi.fn() })

    const { createSDKSession, sendSDKMessage } = await loadModule()
    const state = createSDKSession({ sessionId: "watch-repeat", cwd: "/tmp", message: "first" })
    await captured[0].completed
    await waitUntil(() => !state.running)
    state.jsonlPath = "/tmp/watch-repeat.jsonl"

    sendSDKMessage("watch-repeat", "second")
    expect(state.subagentWatcher).not.toBeNull()
    await captured[1].completed
    await waitUntil(() => state.subagentWatcher === null)
    expect(firstClose).toHaveBeenCalledTimes(1)

    sendSDKMessage("watch-repeat", "third")
    expect(state.subagentWatcher).not.toBeNull()
    await captured[2].completed
    await waitUntil(() => state.subagentWatcher === null)
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(watchSubagents).toHaveBeenCalledTimes(2)
  })

  it("closes an active watcher when the session is explicitly stopped", async () => {
    holdQueryOpen = true
    const watcherModule = await import("../subagentWatcher")
    const watchSubagents = vi.mocked(watcherModule.watchSubagents)
    const close = vi.fn()
    watchSubagents.mockReturnValueOnce({ close, rescan: vi.fn() })

    const { attachSubagentWatcher, createSDKSession, sdkSessions, stopSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "watch-stop", cwd: "/tmp", message: "hi" })
    state.jsonlPath = "/tmp/watch-stop.jsonl"
    attachSubagentWatcher(state)

    expect(stopSDKSession("watch-stop")).toBe(true)
    expect(close).toHaveBeenCalledTimes(1)
    expect(sdkSessions.has("watch-stop")).toBe(false)
    releaseHeldQuery?.()
  })
})

describe("sdk-session effort propagation", () => {
  it("queues follow-ups on one persistent input stream instead of starting or closing another query", async () => {
    holdQueryAfterMessages = true
    const { createSDKSession, sendSDKMessage } = await loadModule()
    const state = createSDKSession({
      sessionId: "persistent-input",
      cwd: "/tmp",
      message: "first",
      ultracode: true,
    })
    await waitUntil(() => captured.length === 1)
    await waitUntil(() => !state.running)

    // A turn result was emitted, but the SDK query remains alive because a
    // background workflow can continue beyond that boundary.
    expect(state.activeQuery).not.toBeNull()

    const input = captured[0].prompt as AsyncIterable<Record<string, unknown>>
    const messages = input[Symbol.asyncIterator]()
    const first = await messages.next()

    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({
      type: "user",
      message: { content: [{ type: "text", text: "first" }] },
    })

    sendSDKMessage("persistent-input", "follow-up")
    const second = await messages.next()

    expect(second.done).toBe(false)
    expect(second.value).toMatchObject({
      type: "user",
      message: { content: [{ type: "text", text: "follow-up" }] },
    })
    expect(captured).toHaveLength(1)
    expect(streamInputSpy).not.toHaveBeenCalled()

    state.messageStream?.close()
    releaseQueryAfterMessages?.()
  })

  it("createSDKSession passes the initial effort to the first query", async () => {
    const { createSDKSession } = await loadModule()
    createSDKSession({
      sessionId: "s1",
      cwd: "/tmp",
      message: "hi",
      effort: "low",
    })
    await waitUntil(() => captured.length === 1)
    expect(captured[0].options.effort).toBe("low")
  })

  it("resumeSDKSession with a new effort starts the next query with the new effort", async () => {
    const { createSDKSession, resumeSDKSession } = await loadModule()

    createSDKSession({
      sessionId: "s2",
      cwd: "/tmp",
      message: "first",
      effort: "low",
    })
    await waitUntil(() => captured.length === 1)
    expect(captured[0].options.effort).toBe("low")

    // Let the first turn finish before the next "user prompt"
    await captured[0].completed
    await Promise.resolve()

    resumeSDKSession({
      sessionId: "s2",
      cwd: "/tmp",
      message: "second",
      effort: "high",
    })
    await waitUntil(() => captured.length === 2)
    expect(captured[1].options.effort).toBe("high")
  })

  it("sendSDKMessage during a running turn updates state.effort so the NEXT restart uses it", async () => {
    // Regression: prior to the fix, streamInput mid-turn would never
    // record the user's new effort, so if the Query was ever restarted
    // for the same session (after finishing the current turn), it would
    // still use the stale effort.
    const { createSDKSession, sendSDKMessage, sdkSessions } = await loadModule()

    createSDKSession({
      sessionId: "s3",
      cwd: "/tmp",
      message: "first",
      effort: "low",
    })
    await waitUntil(() => captured.length === 1)

    // Simulate the frontend posting a follow-up message WITH a new effort
    // while state.running is still true (mid-turn).
    sendSDKMessage("s3", "follow-up", undefined, { effort: "high" })

    const state = sdkSessions.get("s3")
    expect(state?.effort).toBe("high")
  })

  it("sendSDKMessage during a running turn calls applyFlagSettings to update effort live", async () => {
    const { createSDKSession, sendSDKMessage } = await loadModule()

    createSDKSession({
      sessionId: "s4",
      cwd: "/tmp",
      message: "first",
      effort: "low",
    })
    await waitUntil(() => captured.length === 1)
    expect(applyFlagSettingsSpy).not.toBeNull()

    sendSDKMessage("s4", "follow-up", undefined, { effort: "high" })

    // Give the mid-turn update a tick to dispatch
    await Promise.resolve()
    await Promise.resolve()

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ effortLevel: "high" }),
    )
  })

  it("sendSDKMessage applies Max live — applyFlagSettings accepts it session-scoped", async () => {
    const { createSDKSession, sendSDKMessage } = await loadModule()

    createSDKSession({
      sessionId: "s4-max",
      cwd: "/tmp",
      message: "first",
      effort: "high",
    })
    await waitUntil(() => captured.length === 1)

    sendSDKMessage("s4-max", "follow-up", undefined, { effort: "max" })

    await Promise.resolve()
    await Promise.resolve()

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ effortLevel: "max" }),
    )
  })

  it("updateSDKSession applies Max live instead of staging it for the next resume", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()

    createSDKSession({
      sessionId: "live-max",
      cwd: "/tmp",
      message: "first",
      effort: "high",
    })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("live-max", { effort: "max" })

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ effortLevel: "max" }),
    )
    expect(result.appliedLive).toContain("effortLevel")
  })

  it("clears the effort override live when the user picks the provider default", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()

    createSDKSession({
      sessionId: "live-default-effort",
      cwd: "/tmp",
      message: "first",
      effort: "max",
    })
    await waitUntil(() => captured.length === 1)

    await updateSDKSession("live-default-effort", { effort: "" })

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ effortLevel: null }),
    )
  })

  it("sendSDKMessage during a running turn calls setModel when the model changes", async () => {
    const { createSDKSession, sendSDKMessage } = await loadModule()

    createSDKSession({
      sessionId: "s5",
      cwd: "/tmp",
      message: "first",
      model: "claude-sonnet-4-6",
    })
    await waitUntil(() => captured.length === 1)
    expect(setModelSpy).not.toBeNull()

    sendSDKMessage("s5", "follow-up", undefined, { model: "claude-opus-4-7" })

    await Promise.resolve()
    await Promise.resolve()

    expect(setModelSpy).toHaveBeenCalledWith("claude-opus-4-7")
  })

  it("keeps the session's model and effort when a send after an interrupt carries empty ones", async () => {
    // Regression: a team-edition send takes the stored config's Default ("")
    // for model and effort. Read as a pick, the empty model became
    // setModel(undefined) — the CLI's "/model default" — and the turn after an
    // Interrupt ran on the provider default while the composer showed Haiku.
    holdQueryAfterMessages = true
    const { createSDKSession, interruptSDKTurn, sendSDKMessage, sdkSessions } = await loadModule()
    const state = createSDKSession({
      sessionId: "empty-send-settings",
      cwd: "/tmp",
      message: "first",
      model: "haiku",
      effort: "high",
    })
    await waitUntil(() => captured.length === 1)
    state.running = true
    expect(await interruptSDKTurn("empty-send-settings")).toBe(true)

    sendSDKMessage("empty-send-settings", "again", undefined, { model: "", effort: "" })
    await Promise.resolve()
    await Promise.resolve()

    expect(setModelSpy).not.toHaveBeenCalled()
    expect(applyFlagSettingsSpy).not.toHaveBeenCalled()
    expect(sdkSessions.get("empty-send-settings")).toMatchObject({ model: "haiku", effort: "high" })
    expect(captured).toHaveLength(1)

    state.messageStream?.close()
    releaseQueryAfterMessages?.()
  })

  it("still resets the model live when a settings change picks the provider default", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()
    createSDKSession({ sessionId: "live-default-model", cwd: "/tmp", message: "first", model: "haiku" })
    await waitUntil(() => captured.length === 1)

    await updateSDKSession("live-default-model", { model: "" })

    expect(setModelSpy).toHaveBeenCalledWith(undefined)
  })

  it("ultracode at creation keeps the selected effort and injects the ultracode setting", async () => {
    const { createSDKSession } = await loadModule()

    createSDKSession({
      sessionId: "u1",
      cwd: "/tmp",
      message: "first",
      effort: "low",
      ultracode: true,
    })
    await waitUntil(() => captured.length === 1)

    expect(captured[0].options.effort).toBe("low")
    // ultracode is supplied via the settings layer, with workflows enabled
    expect(captured[0].options.settings).toEqual(
      expect.objectContaining({ ultracode: true, enableWorkflows: true }),
    )
  })

  it("non-ultracode sessions only turn auto-compact on", async () => {
    const { createSDKSession } = await loadModule()

    createSDKSession({
      sessionId: "u2",
      cwd: "/tmp",
      message: "first",
      effort: "high",
    })
    await waitUntil(() => captured.length === 1)

    expect(captured[0].options.effort).toBe("high")
    // A full session refuses every message, so it compacts even when the user's settings turn that off.
    expect(captured[0].options.settings).toEqual({ autoCompactEnabled: true })
  })

  it("turns on Code Mode in the settings layer, new and resumed sessions alike, while the setting is on", async () => {
    codeMode.settings = { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } }
    try {
      const { createSDKSession, resumeSDKSession } = await loadModule()
      createSDKSession({ sessionId: "cm-new", cwd: "/tmp", message: "first" })
      await waitUntil(() => captured.length === 1)
      expect(captured[0].options.settings).toEqual({ autoCompactEnabled: true, env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } })

      resumeSDKSession({ sessionId: "cm-resumed", cwd: "/tmp", message: "again" })
      await waitUntil(() => captured.length === 2)
      expect(captured[1].options.resume).toBe("cm-resumed")
      expect(captured[1].options.settings).toEqual(expect.objectContaining({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } }))

      // Undo with no live query resumes the transcript in a control query, which needs it too.
      const { rewindClaudeFiles } = await loadModule()
      await rewindClaudeFiles("cm-cold", "user-1", "/tmp", true)
      const control = captured.at(-1)!
      expect(control.options.resume).toBe("cm-cold")
      expect(control.options.settings).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } })
    } finally {
      codeMode.settings = {}
    }
  })

  it("passes Fast as an independent Claude session setting", async () => {
    const { createSDKSession } = await loadModule()
    createSDKSession({
      sessionId: "fast-1",
      cwd: "/tmp",
      message: "first",
      effort: "low",
      fastMode: true,
    })
    await waitUntil(() => captured.length === 1)

    expect(captured[0].options.effort).toBe("low")
    expect(captured[0].options.settings).toEqual(expect.objectContaining({ fastMode: true }))
  })

  it("applies Fast and Auto live without restarting the query", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    createSDKSession({ sessionId: "live-settings", cwd: "/tmp", message: "first" })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("live-settings", {
      fastMode: true,
      permissionMode: "auto",
    })

    expect(sdkSessions.get("live-settings")?.fastMode).toBe(true)
    expect(sdkSessions.get("live-settings")?.permissionMode).toBe("auto")
    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(expect.objectContaining({ fastMode: true }))
    expect(setPermissionModeSpy).toHaveBeenCalledWith("auto")
    expect(result.found).toBe(true)
  })

  it("applies Ultracode through live settings without touching effort", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    createSDKSession({
      sessionId: "live-ultracode",
      cwd: "/tmp",
      message: "first",
      effort: "high",
    })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("live-ultracode", { ultracode: true })

    expect(sdkSessions.get("live-ultracode")?.ultracode).toBe(true)
    expect(applyFlagSettingsSpy).toHaveBeenCalledWith({ ultracode: true, enableWorkflows: true })
    expect(result.appliedLive).toEqual(["ultracode", "enableWorkflows"])
  })

  it("re-states Ultracode when the effort changes, so the new level does not switch it off", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()
    createSDKSession({
      sessionId: "live-ultracode-effort",
      cwd: "/tmp",
      message: "first",
      effort: "high",
      ultracode: true,
    })
    await waitUntil(() => captured.length === 1)

    await updateSDKSession("live-ultracode-effort", { effort: "medium" })

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith({
      ultracode: true,
      enableWorkflows: true,
      effortLevel: "medium",
    })
  })

  it("applies scoped tool rules and clears MCP servers live", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()
    createSDKSession({
      sessionId: "live-permissions",
      cwd: "/tmp",
      message: "first",
      permissionMode: "default",
      mcpConfig: JSON.stringify({ local: { command: "test" } }),
    })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("live-permissions", {
      allowedTools: ["Bash(git status)"],
      disallowedTools: ["Bash(rm *)"],
      mcpConfig: null,
    })

    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(expect.objectContaining({
      permissions: {
        allow: ["Bash(git status)"],
        deny: ["Bash(rm *)"],
        defaultMode: "default",
      },
    }))
    expect(setMcpServersSpy).toHaveBeenCalledWith({})
    expect(result.appliedLive).toEqual(expect.arrayContaining(["permissions", "mcpConfig"]))
  })

  it("enabling ultracode mid-turn applies the flag live and leaves effort alone", async () => {
    const { createSDKSession, sendSDKMessage, sdkSessions } = await loadModule()

    createSDKSession({
      sessionId: "u3",
      cwd: "/tmp",
      message: "first",
      effort: "low",
    })
    await waitUntil(() => captured.length === 1)
    expect(applyFlagSettingsSpy).not.toBeNull()

    sendSDKMessage("u3", "follow-up", undefined, { ultracode: true })

    await Promise.resolve()
    await Promise.resolve()

    expect(sdkSessions.get("u3")?.ultracode).toBe(true)
    expect(applyFlagSettingsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ ultracode: true }),
    )
    expect(applyFlagSettingsSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ effortLevel: expect.anything() }),
    )
  })
})

describe("sdk-session stream bus wiring", () => {
  async function loadStreamBusMock() {
    return await import("../lib/streamBus")
  }

  it("enables includePartialMessages and forwardSubagentText on queries", async () => {
    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "st1", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)

    const opts = captured[0].options as Record<string, unknown>
    expect(opts.includePartialMessages).toBe(true)
    expect(opts.forwardSubagentText).toBe(true)
  })

  it("publishes stream_event messages to the bus with their parent_tool_use_id", async () => {
    const streamBus = await loadStreamBusMock()
    const rawEvent = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }
    scriptedMessages = [
      { type: "stream_event", event: rawEvent, parent_tool_use_id: null },
      { type: "stream_event", event: rawEvent, parent_tool_use_id: "toolu_42" },
      { type: "result", is_error: false },
    ]

    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "st2", cwd: "/tmp", message: "hi" })
    await waitUntil(() => vi.mocked(streamBus.publish).mock.calls.length >= 2)

    expect(streamBus.publish).toHaveBeenCalledWith("st2", rawEvent, null)
    expect(streamBus.publish).toHaveBeenCalledWith("st2", rawEvent, "toolu_42")
  })

  it("calls completeMessage when the complete assistant message arrives", async () => {
    const streamBus = await loadStreamBusMock()
    scriptedMessages = [
      { type: "assistant", message: { id: "msg_abc", content: [] } },
      { type: "result", is_error: false },
    ]

    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "st3", cwd: "/tmp", message: "hi" })
    await waitUntil(() => vi.mocked(streamBus.completeMessage).mock.calls.length >= 1)

    expect(streamBus.completeMessage).toHaveBeenCalledWith("st3", "msg_abc")
  })

  it("keeps distinct messages when streamed and complete replies echo the same user uuid", async () => {
    const streamBus = await loadStreamBusMock()
    const first = { type: "message_start", message: { id: "msg_first" } }
    const second = { type: "message_start", message: { id: "msg_second" } }
    scriptedMessages = [
      { type: "stream_event", event: first, user_message_uuid: "user_1" },
      { type: "assistant", message: { id: "msg_first", content: [] }, user_message_uuid: "user_1" },
      { type: "stream_event", event: second, user_message_uuid: "user_1" },
      { type: "assistant", message: { id: "msg_second", content: [] }, user_message_uuid: "user_1" },
      { type: "result", is_error: false },
    ]
    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "same-user-uuid", cwd: "/tmp", message: "hi" })
    await waitUntil(() => vi.mocked(streamBus.completeMessage).mock.calls.length === 2)
    expect(vi.mocked(streamBus.publish).mock.calls).toEqual([
      ["same-user-uuid", first, null], ["same-user-uuid", second, null],
    ])
    expect(vi.mocked(streamBus.completeMessage).mock.calls).toEqual([
      ["same-user-uuid", "msg_first"], ["same-user-uuid", "msg_second"],
    ])
    expect(streamBus.publishCompleteMessage).not.toHaveBeenCalled()
  })

  it("clears the bus when the turn produces a result", async () => {
    const streamBus = await loadStreamBusMock()
    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "st4", cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)
    await captured[0].completed
    await waitUntil(() => vi.mocked(streamBus.clear).mock.calls.length >= 1)

    expect(streamBus.clear).toHaveBeenCalledWith("st4")
  })

  it("publishes forwarded subagent messages as complete bus messages", async () => {
    const streamBus = await loadStreamBusMock()
    scriptedMessages = [
      {
        type: "assistant",
        message: {
          id: "msg_sub",
          content: [
            { type: "thinking", thinking: "let me look" },
            { type: "text", text: "subagent says hi" },
          ],
        },
        parent_tool_use_id: "toolu_parent",
      },
      { type: "result", is_error: false },
    ]

    const { createSDKSession } = await loadModule()
    createSDKSession({ sessionId: "st6", cwd: "/tmp", message: "hi" })
    await waitUntil(() => vi.mocked(streamBus.publishCompleteMessage).mock.calls.length >= 1)

    expect(streamBus.publishCompleteMessage).toHaveBeenCalledWith("st6", {
      messageId: "msg_sub",
      parentToolUseId: "toolu_parent",
      blocks: [
        { blockType: "thinking", text: "let me look" },
        { blockType: "text", text: "subagent says hi" },
      ],
    })
    // Subagent messages must NOT be treated as main-thread completions
    expect(streamBus.completeMessage).not.toHaveBeenCalledWith("st6", "msg_sub")
  })

  it("binds each subagent to its Agent call by task id, nested ones with their parent", async () => {
    // Twins with identical prompts are the case prompt matching could not
    // tell apart; the task id names each one's transcript exactly.
    const started = (taskId: string, toolUseId: string, extra: Record<string, unknown> = {}) => ({
      type: "system", subtype: "task_started", task_id: taskId, tool_use_id: toolUseId,
      task_type: "local_agent", subagent_type: "general-purpose", description: taskId,
      prompt: "Reply with PONG.", ...extra,
    })
    scriptedMessages = [
      started("a-twin1", "toolu_1"),
      started("a-twin2", "toolu_2"),
      started("a-inner", "toolu_inner", { parent_task_id: "a-twin1", spawn_depth: 2 }),
      // A resumed subagent reports its task id again under another call.
      started("a-twin1", "toolu_send", { is_backgrounded: true }),
      { type: "result", is_error: false },
    ]

    const { createSDKSession } = await loadModule()
    const state = createSDKSession({ sessionId: "st5", cwd: "/tmp", message: "hi" })
    await captured[0].completed
    await waitUntil(() => state.subagentTasks.size === 3)

    expect(state.subagentTasks.get("a-twin1")).toEqual({
      toolUseId: "toolu_1", parentTaskId: undefined, subagentType: "general-purpose", forwardedBytes: 0,
    })
    expect(state.subagentTasks.get("a-twin2")?.toolUseId).toBe("toolu_2")
    expect(state.subagentTasks.get("a-inner")).toMatchObject({ toolUseId: "toolu_inner", parentTaskId: "a-twin1" })
  })
})

describe("sdk-session mid-turn permission mode change", () => {
  function addPending(
    state: { pendingPermissions: Map<string, unknown> },
    requestId: string,
    toolName: string,
  ) {
    const resolve = vi.fn()
    state.pendingPermissions.set(requestId, {
      requestId,
      toolName,
      input: { file_path: "/tmp/x" },
      toolUseId: requestId,
      timestamp: Date.now(),
      resolve,
    })
    return resolve
  }

  it("switching to bypassPermissions auto-allows every pending approval", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-1", cwd: "/tmp", message: "first", permissionMode: "default" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("perm-live-1")!
    const bashResolve = addPending(state, "req-bash", "Bash")
    const editResolve = addPending(state, "req-edit", "Edit")

    await updateSDKSession("perm-live-1", { permissionMode: "bypassPermissions" })

    expect(bashResolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
    expect(editResolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
    expect(state.pendingPermissions.size).toBe(0)
    expect(setPermissionModeSpy).toHaveBeenCalledWith("bypassPermissions")
    releaseHeldQuery?.()
  })

  it("keeps pending approvals for a person when the CLI does not confirm the new mode", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-unconfirmed", cwd: "/tmp", message: "first", permissionMode: "default" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("perm-live-unconfirmed")!
    const bashResolve = addPending(state, "req-bash", "Bash")
    setPermissionModeSpy!.mockResolvedValueOnce(undefined)

    await updateSDKSession("perm-live-unconfirmed", { permissionMode: "bypassPermissions" })

    expect(state.permissionMode).toBe("bypassPermissions")
    expect(bashResolve).not.toHaveBeenCalled()
    expect(state.pendingPermissions.size).toBe(1)
    releaseHeldQuery?.()
  })

  it("answers every pending approval at once and names each one it answered", async () => {
    const { createSDKSession, resolveAllPermissions, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-all", cwd: "/tmp", message: "first" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("perm-live-all")!
    const first = addPending(state, "req-1", "Bash")
    const second = addPending(state, "req-2", "Bash")

    expect(resolveAllPermissions("perm-live-all", "deny")).toEqual([
      expect.objectContaining({ requestId: "req-1", toolUseId: "req-1", toolName: "Bash" }),
      expect.objectContaining({ requestId: "req-2", toolUseId: "req-2", toolName: "Bash" }),
    ])
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ behavior: "deny" }))
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ behavior: "deny" }))
    expect(state.pendingPermissions.size).toBe(0)
    releaseHeldQuery?.()
  })

  it("switching to acceptEdits auto-allows only pending edit approvals", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-2", cwd: "/tmp", message: "first" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("perm-live-2")!
    const bashResolve = addPending(state, "req-bash", "Bash")
    const writeResolve = addPending(state, "req-write", "Write")

    await updateSDKSession("perm-live-2", { permissionMode: "acceptEdits" })

    expect(writeResolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
    expect(bashResolve).not.toHaveBeenCalled()
    expect(state.pendingPermissions.size).toBe(1)
    expect(state.pendingPermissions.has("req-bash")).toBe(true)
    releaseHeldQuery?.()
  })

  it("reports the permission settings it changed and the requests the new mode approved", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-report", cwd: "/tmp", message: "first", permissionMode: "default" })
    await waitUntil(() => captured.length === 1)
    const state = sdkSessions.get("perm-live-report")!
    addPending(state, "req-bash", "Bash")
    addPending(state, "req-edit", "Edit")

    const result = await updateSDKSession("perm-live-report", {
      permissionMode: "bypassPermissions",
      disallowedTools: ["Bash(rm *)"],
    })

    expect(result.permissionChange).toEqual({
      permissionMode: "bypassPermissions",
      allowedTools: [],
      disallowedTools: ["Bash(rm *)"],
      autoApproved: [
        { requestId: "req-bash", toolName: "Bash" },
        { requestId: "req-edit", toolName: "Edit" },
      ],
    })
    releaseHeldQuery?.()
  })

  it("reports a tool rule change that approved nothing", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-rules", cwd: "/tmp", message: "first", permissionMode: "plan" })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("perm-live-rules", { allowedTools: ["Bash(git status)"] })

    expect(result.permissionChange).toEqual({
      permissionMode: "plan",
      allowedTools: ["Bash(git status)"],
      disallowedTools: [],
      autoApproved: [],
    })
    releaseHeldQuery?.()
  })

  it("reports no permission change when the update restates the current settings", async () => {
    const { createSDKSession, updateSDKSession } = await loadModule()
    holdQueryOpen = true
    createSDKSession({
      sessionId: "perm-live-same",
      cwd: "/tmp",
      message: "first",
      permissionMode: "acceptEdits",
      allowedTools: ["Read"],
    })
    await waitUntil(() => captured.length === 1)

    const result = await updateSDKSession("perm-live-same", {
      model: "model-x",
      permissionMode: "acceptEdits",
      allowedTools: ["Read"],
      disallowedTools: [],
    })

    expect(result.permissionChange).toBeNull()
    releaseHeldQuery?.()
  })

  it("an unrelated mode change leaves pending approvals untouched", async () => {
    const { createSDKSession, updateSDKSession, sdkSessions } = await loadModule()
    holdQueryOpen = true
    createSDKSession({ sessionId: "perm-live-3", cwd: "/tmp", message: "first" })
    await waitUntil(() => captured.length === 1)

    const state = sdkSessions.get("perm-live-3")!
    const bashResolve = addPending(state, "req-bash", "Bash")

    await updateSDKSession("perm-live-3", { permissionMode: "plan" })

    expect(bashResolve).not.toHaveBeenCalled()
    expect(state.pendingPermissions.size).toBe(1)
    releaseHeldQuery?.()
  })
})

describe("sdk-session MCP elicitation handling", () => {
  /** Start a live session whose query is held open, and return its onElicitation. */
  async function startSession(sessionId: string) {
    const mod = await loadModule()
    holdQueryOpen = true
    mod.createSDKSession({ sessionId, cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)
    return { mod, options: captured[0].options }
  }

  it("parks a form elicitation until the UI answers it", async () => {
    const { mod, options } = await startSession("elicit-form")
    const controller = new AbortController()

    const pending = options.onElicitation!({
      serverName: "github",
      message: "Enter your access token",
      mode: "form",
      title: "GitHub",
      requestedSchema: {
        type: "object",
        properties: {
          token: { type: "string", title: "Token", description: "A classic PAT" },
          scope: { type: "string", enum: ["repo", "gist"] },
          remember: { type: "boolean", default: true },
        },
        required: ["token"],
      },
    }, { signal: controller.signal, requestId: "req-form-1" })

    expect(mod.sdkSessions.get("elicit-form")?.pendingElicitations.size).toBe(1)
    expect(mod.listAgentPromptSessionIds()).toContain("elicit-form")
    const [parked] = mod.getSDKElicitations("elicit-form")
    expect(parked.requestId).toBe("req-form-1")
    expect(parked.serverName).toBe("github")
    expect(parked.mode).toBe("form")
    expect(parked.askedAt).toBeGreaterThan(0)
    expect(parked.fields).toEqual([
      { name: "token", label: "Token", type: "string", required: true, description: "A classic PAT" },
      {
        name: "scope",
        label: "scope",
        type: "enum",
        required: false,
        options: [{ value: "repo", label: "repo" }, { value: "gist", label: "gist" }],
      },
      { name: "remember", label: "remember", type: "boolean", required: false, defaultValue: true },
    ])

    expect(mod.resolveElicitation("elicit-form", "req-form-1", {
      action: "accept",
      content: { token: "ghp_x", scope: "repo", remember: false },
    })).toEqual({ found: true })
    await expect(pending).resolves.toEqual({
      action: "accept",
      content: { token: "ghp_x", scope: "repo", remember: false },
    })
    expect(mod.sdkSessions.get("elicit-form")?.pendingElicitations.size).toBe(0)
    releaseHeldQuery?.()
  })

  it("parks a url elicitation with the link to open", async () => {
    const { mod, options } = await startSession("elicit-url")
    const controller = new AbortController()

    const pending = options.onElicitation!({
      serverName: "linear",
      message: "Authorize Cogpit in your browser",
      mode: "url",
      url: "https://linear.app/oauth/authorize?x=1",
      elicitationId: "elic-9",
    }, { signal: controller.signal, requestId: "req-url-1" })

    const [parked] = mod.getSDKElicitations("elicit-url")
    expect(parked).toMatchObject({
      requestId: "req-url-1",
      mode: "url",
      url: "https://linear.app/oauth/authorize?x=1",
      fields: [],
    })

    expect(mod.resolveElicitation("elicit-url", "req-url-1", { action: "accept" }))
      .toEqual({ found: true })
    await expect(pending).resolves.toEqual({ action: "accept" })
    releaseHeldQuery?.()
  })

  it("declines a parked elicitation when the request aborts", async () => {
    const { mod, options } = await startSession("elicit-abort")
    const controller = new AbortController()

    const pending = options.onElicitation!(
      { serverName: "github", message: "Token?" },
      { signal: controller.signal, requestId: "req-abort-1" },
    )
    expect(mod.sdkSessions.get("elicit-abort")?.pendingElicitations.size).toBe(1)

    controller.abort()

    await expect(pending).resolves.toEqual({ action: "decline" })
    expect(mod.sdkSessions.get("elicit-abort")?.pendingElicitations.size).toBe(0)
    releaseHeldQuery?.()
  })

  it("declines a schema it cannot render instead of parking it forever", async () => {
    const streamBus = await import("../lib/streamBus")
    const { mod, options } = await startSession("elicit-rich")
    const controller = new AbortController()

    const pending = options.onElicitation!({
      serverName: "jira",
      message: "Configure the board",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { filters: { type: "array", items: { type: "string" } } },
      },
    }, { signal: controller.signal, requestId: "req-rich-1" })

    await expect(pending).resolves.toEqual({ action: "decline" })
    expect(mod.sdkSessions.get("elicit-rich")?.pendingElicitations.size).toBe(0)
    // A silent decline is the bug this handler exists to remove: say why.
    expect(streamBus.publishError).toHaveBeenCalledWith(
      "elicit-rich",
      expect.stringContaining("jira"),
    )
    expect(vi.mocked(streamBus.publishError).mock.calls[0][1]).toContain("filters")
    releaseHeldQuery?.()
  })

  it("refuses an answer whose content is not primitive form values", async () => {
    const { mod, options } = await startSession("elicit-bad")
    const controller = new AbortController()

    void options.onElicitation!(
      { serverName: "github", message: "Token?" },
      { signal: controller.signal, requestId: "req-bad-1" },
    )

    expect(mod.resolveElicitation("elicit-bad", "req-bad-1", {
      action: "accept",
      content: { nested: { deep: true } } as never,
    })).toEqual({ found: false })
    expect(mod.sdkSessions.get("elicit-bad")?.pendingElicitations.size).toBe(1)
    releaseHeldQuery?.()
  })

  it("reports nothing pending for an unknown session or request", async () => {
    const { mod } = await startSession("elicit-none")
    expect(mod.getSDKElicitations("nope")).toEqual([])
    expect(mod.resolveElicitation("nope", "req-x", { action: "decline" })).toEqual({ found: false })
    expect(mod.resolveElicitation("elicit-none", "req-x", { action: "decline" }))
      .toEqual({ found: false })
    releaseHeldQuery?.()
  })

  it("cancels parked elicitations when the session is stopped", async () => {
    const { mod, options } = await startSession("elicit-stop")
    const controller = new AbortController()

    const pending = options.onElicitation!(
      { serverName: "github", message: "Token?" },
      { signal: controller.signal, requestId: "req-stop-1" },
    )

    mod.stopSDKSession("elicit-stop")

    await expect(pending).resolves.toEqual({ action: "cancel" })
    releaseHeldQuery?.()
  })
})

describe("sdk-session user dialogs", () => {
  async function startSession(sessionId: string) {
    const mod = await loadModule()
    holdQueryOpen = true
    mod.createSDKSession({ sessionId, cwd: "/tmp", message: "hi" })
    await waitUntil(() => captured.length === 1)
    return { mod, options: captured[0].options }
  }

  it("declares only the dialog kinds the UI renders, alongside the callback", async () => {
    const { options } = await startSession("dialog-opts")
    // A non-empty list without onUserDialog throws at option intake, and a kind
    // Cogpit cannot render would be routed to a surface that drops it.
    expect(options.supportedDialogKinds).toEqual(["refusal_fallback_prompt"])
    expect(options.onUserDialog).toBeDefined()
    releaseHeldQuery?.()
  })

  it("parks a refusal fallback dialog until the user chooses", async () => {
    const { mod, options } = await startSession("dialog-refusal")
    const controller = new AbortController()

    const pending = options.onUserDialog!({
      dialogKind: "refusal_fallback_prompt",
      payload: {
        originalModel: "claude-opus-5",
        fallbackModel: "claude-opus-4-8",
        guidanceText: "Try a narrower request",
        retractedMessageUuids: ["uuid-1"],
      },
    }, { signal: controller.signal, requestId: "dlg-1" })

    expect(mod.listAgentPromptSessionIds()).toContain("dialog-refusal")
    expect(mod.getSDKUserDialogs("dialog-refusal")).toEqual([{
      sessionId: "dialog-refusal",
      requestId: "dlg-1",
      dialogKind: "refusal_fallback_prompt",
      askedAt: expect.any(Number),
      originalModel: "claude-opus-5",
      fallbackModel: "claude-opus-4-8",
      guidanceText: "Try a narrower request",
    }])

    expect(mod.resolveUserDialog("dialog-refusal", "dlg-1", "retry_fallback"))
      .toEqual({ found: true })
    await expect(pending).resolves.toEqual({
      behavior: "completed",
      result: "retry_fallback",
    })
    expect(mod.getSDKUserDialogs("dialog-refusal")).toEqual([])
    releaseHeldQuery?.()
  })

  it("answers a dismissed dialog with cancelled so the CLI applies its default", async () => {
    const { mod, options } = await startSession("dialog-dismiss")
    const controller = new AbortController()

    const pending = options.onUserDialog!({
      dialogKind: "refusal_fallback_prompt",
      payload: { originalModel: "a", fallbackModel: "b" },
    }, { signal: controller.signal, requestId: "dlg-2" })

    expect(mod.resolveUserDialog("dialog-dismiss", "dlg-2", "cancelled")).toEqual({ found: true })
    await expect(pending).resolves.toEqual({ behavior: "cancelled" })
    releaseHeldQuery?.()
  })

  it("rejects a choice the dialog kind does not define", async () => {
    const { mod, options } = await startSession("dialog-bad-choice")
    const controller = new AbortController()

    void options.onUserDialog!({
      dialogKind: "refusal_fallback_prompt",
      payload: { originalModel: "a", fallbackModel: "b" },
    }, { signal: controller.signal, requestId: "dlg-3" })

    expect(mod.resolveUserDialog("dialog-bad-choice", "dlg-3", "explode" as never))
      .toEqual({ found: false })
    expect(mod.getSDKUserDialogs("dialog-bad-choice")).toHaveLength(1)
    releaseHeldQuery?.()
  })

  it("leaves an undeclared dialog kind unanswered instead of settling it", async () => {
    // On a multi-client session the request reaches every attached client, so
    // answering "cancelled" here would dismiss a dialog another client declared
    // and is rendering. Returning null sends no answer; the CLI cancels it at
    // its own deadline. (sdk.d.ts, SDKControlRequestUserDialogRequest.dialog_kind)
    const { mod, options } = await startSession("dialog-unknown")
    const controller = new AbortController()

    const pending = options.onUserDialog!({
      dialogKind: "some_future_prompt",
      payload: { anything: true },
    }, { signal: controller.signal, requestId: "dlg-4" })

    await expect(pending).resolves.toBeNull()
    expect(mod.getSDKUserDialogs("dialog-unknown")).toEqual([])
    releaseHeldQuery?.()
  })

  it("cancels a declared dialog kind whose payload it cannot read", async () => {
    // This kind IS declared, so Cogpit owns it: settling as cancelled makes the
    // CLI apply the dialog's default rather than wait out the park deadline.
    const { mod, options } = await startSession("dialog-malformed")
    const controller = new AbortController()

    const pending = options.onUserDialog!({
      dialogKind: "refusal_fallback_prompt",
      payload: { originalModel: 42 },
    }, { signal: controller.signal, requestId: "dlg-6" })

    await expect(pending).resolves.toEqual({ behavior: "cancelled" })
    expect(mod.getSDKUserDialogs("dialog-malformed")).toEqual([])
    releaseHeldQuery?.()
  })

  it("cancels a parked dialog when the request aborts", async () => {
    const { mod, options } = await startSession("dialog-abort")
    const controller = new AbortController()

    const pending = options.onUserDialog!({
      dialogKind: "refusal_fallback_prompt",
      payload: { originalModel: "a", fallbackModel: "b" },
    }, { signal: controller.signal, requestId: "dlg-5" })

    controller.abort()

    await expect(pending).resolves.toEqual({ behavior: "cancelled" })
    expect(mod.getSDKUserDialogs("dialog-abort")).toEqual([])
    releaseHeldQuery?.()
  })
})

describe("sdk-session native worktree startup", () => {
  const worktree = "/project/.claude/worktrees/worker"
  // A cold import of the runtime can outlast waitFor's default second on a slow runner.
  beforeAll(async () => { await import("../agents/claudeRuntime") })
  beforeEach(() => { claudeBinary.path = process.execPath })
  afterEach(() => { claudeBinary.path = undefined })

  async function startWorktreeSession(gate: () => Promise<void>) {
    const { claudeRuntime } = await import("../agents/claudeRuntime")
    return claudeRuntime.start({ dirName: "-project", cwd: "/project", worktreeName: "worker", message: "First prompt", beforeFirstTurn: gate })
  }

  it("readies the worktree the CLI reports and returns before the first turn ends", async () => {
    const cli: NativeCli = { cwd: worktree, runsHooks: true, turnsStarted: 0, results: 0, releaseTurn: null }
    nativeCli = cli
    let release!: () => void
    const gate = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const started = startWorktreeSession(gate)

    await vi.waitFor(() => expect(gate).toHaveBeenCalledWith(expect.objectContaining({ cwd: worktree, nativeWorktree: true })), { timeout: 10_000 })
    expect(captured[0].options.hooks!.SessionStart).toBeUndefined()
    expect(cli.turnsStarted).toBe(0)
    release()

    const session = await started
    expect(session.cwd).toBe(worktree)
    expect(cli.turnsStarted).toBe(1)
    expect(cli.results).toBe(0)
    cli.releaseTurn?.()
  })

  it("stops the first prompt when readiness is refused", async () => {
    const cli: NativeCli = { cwd: worktree, runsHooks: true, turnsStarted: 0, results: 0, releaseTurn: null }
    nativeCli = cli
    const refused = new Error("setup refused")

    await expect(startWorktreeSession(async () => { throw refused })).rejects.toBe(refused)
    expect(cli.turnsStarted).toBe(0)
  })

  it("fails instead of waiting forever when the first turn ends without readiness", async () => {
    const cli: NativeCli = { cwd: worktree, runsHooks: false, turnsStarted: 0, results: 0, releaseTurn: null }
    nativeCli = cli
    const gate = vi.fn(async () => {})
    const started = startWorktreeSession(gate)
    await vi.waitFor(() => expect(cli.releaseTurn).not.toBeNull(), { timeout: 10_000 })
    cli.releaseTurn!()

    await expect(started).rejects.toMatchObject({ code: "SPAWN_FAILED" })
    expect(gate).not.toHaveBeenCalled()
  })
})

describe("sdk-session failure log", () => {
  it("stays quiet when a query answers its turn and then shuts down", async () => {
    const sdk = await loadModule()
    const state = sdk.createSDKSession({ sessionId: "quiet-success", cwd: "/tmp", message: "hi" })
    await waitUntil(() => !state.running && !state.activeQuery)
    expect(failureLog.logAgentFailure).not.toHaveBeenCalled()
  })

  it("logs a failed turn once, with the API status", async () => {
    scriptedMessages = [
      { type: "assistant", message: { content: [] } },
      { type: "result", is_error: true, result: "Invalid API key · Fix external API key", api_error_status: 401 },
    ]
    const sdk = await loadModule()
    const state = sdk.createSDKSession({ sessionId: "signed-out", cwd: "/tmp", message: "hi" })
    await waitUntil(() => !state.running && !state.activeQuery)
    expect(failureLog.logAgentFailure).toHaveBeenCalledExactlyOnceWith("turn", {
      sessionId: "signed-out", kind: "claude", message: "Invalid API key · Fix external API key", httpStatus: 401,
    })
  })

  it("logs a process that dies with a turn still owed once, not again on shutdown", async () => {
    scriptedError = new Error("Claude Code process exited with code 1")
    const sdk = await loadModule()
    const state = sdk.createSDKSession({ sessionId: "crashed", cwd: "/tmp", message: "hi" })
    state.onResult = vi.fn()
    await waitUntil(() => !state.activeQuery)
    expect(failureLog.logAgentFailure).toHaveBeenCalledOnce()
    expect(failureLog.logAgentFailure.mock.calls[0][1]).toMatchObject({ sessionId: "crashed", message: expect.stringContaining("exited with code 1") })
  })
})

describe("sdk-session CLI 2.1.326 catch-up", () => {
  const INIT = { type: "system", subtype: "init", cwd: "/tmp", permissionMode: "default", capabilities: ["ask_user_question_unanswered_v1"] }

  /** A live session whose query has processed `messages` and stays open. */
  async function liveSession(sessionId: string, messages: unknown[], opts: Record<string, unknown> = {}) {
    const sdk = await loadModule()
    scriptedMessages = messages
    holdQueryAfterMessages = true
    const state = sdk.createSDKSession({ sessionId, cwd: "/tmp", message: "hi", permissionMode: "default", ...opts })
    await waitUntil(() => releaseQueryAfterMessages !== null)
    return { sdk, state }
  }

  it("follows the permission mode the CLI reports and has viewers read the config again", async () => {
    const streamBus = await import("../lib/streamBus")
    // Auto mode starts in Manual where it is unavailable (2.1.323).
    const { state } = await liveSession("mode-readback", [INIT], { permissionMode: "auto" })
    await waitUntil(() => vi.mocked(streamBus.publishSessionConfig).mock.calls.length === 1)
    expect(state.permissionMode).toBe("default")
    expect(storedConfigs.get("mode-readback.jsonl")).toEqual({ permissionMode: "default" })
    expect(streamBus.publishSessionConfig).toHaveBeenCalledWith("mode-readback")
    releaseQueryAfterMessages?.()
  })

  it("follows a mode change the CLI reports on system/status", async () => {
    const streamBus = await import("../lib/streamBus")
    const { state } = await liveSession("mode-status", [
      INIT,
      { type: "system", subtype: "status", status: null, permissionMode: "acceptEdits" },
    ])
    // Once for the mode the session started in, once for the change.
    await waitUntil(() => vi.mocked(streamBus.publishSessionConfig).mock.calls.length === 2)
    expect(state.permissionMode).toBe("acceptEdits")
    expect(storedConfigs.get("mode-status.jsonl")).toEqual({ permissionMode: "acceptEdits" })
    releaseQueryAfterMessages?.()
  })

  it("starts every session able to switch to bypass, in bypass when no mode was asked for", async () => {
    await liveSession("mode-unset", [INIT], { permissionMode: undefined })
    expect(captured.at(-1)?.options).toEqual(expect.objectContaining({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }))
    await liveSession("mode-asked", [INIT], { permissionMode: "plan" })
    expect(captured.at(-1)?.options).toEqual(expect.objectContaining({ permissionMode: "plan", allowDangerouslySkipPermissions: true }))
  })

  it("tells no viewer to read the config again while it holds the mode the CLI reports", async () => {
    const streamBus = await import("../lib/streamBus")
    const { updateSessionConfig } = await import("../lib/sessionConfigStore")
    storedConfigs.set("mode-same.jsonl", { permissionMode: "default" })
    const { state } = await liveSession("mode-same", [INIT, { ...INIT }])
    await waitUntil(() => vi.mocked(updateSessionConfig).mock.calls.length === 2)
    expect(storedConfigs.get("mode-same.jsonl")).toEqual({ permissionMode: "default" })
    expect(streamBus.publishSessionConfig).not.toHaveBeenCalled()
    expect(state.permissionMode).toBe("default")
    releaseQueryAfterMessages?.()
  })

  it("stores the bypass a session started without a mode runs in, over the mode a client seeded", async () => {
    const streamBus = await import("../lib/streamBus")
    // The owner opened the session and seeded the picker's Ask before the next turn's init.
    storedConfigs.set("mode-seeded.jsonl", { permissionMode: "default", effort: "high" })
    const { state } = await liveSession("mode-seeded", [{ ...INIT, permissionMode: "bypassPermissions" }], { permissionMode: undefined })
    await waitUntil(() => vi.mocked(streamBus.publishSessionConfig).mock.calls.length === 1)
    expect(state.permissionMode).toBe("bypassPermissions")
    expect(storedConfigs.get("mode-seeded.jsonl")).toEqual({ permissionMode: "bypassPermissions", effort: "high" })
    expect(streamBus.publishSessionConfig).toHaveBeenCalledWith("mode-seeded")
    releaseQueryAfterMessages?.()
  })

  it("keeps the old mode and approves nothing when the CLI refuses a switch", async () => {
    const streamBus = await import("../lib/streamBus")
    const { sdk, state } = await liveSession("mode-refused", [INIT])
    const resolve = vi.fn()
    state.pendingPermissions.set("req-bash", { requestId: "req-bash", toolName: "Bash", input: {}, toolUseId: "req-bash", timestamp: 0, resolve })
    setPermissionModeSpy!.mockRejectedValueOnce(new Error("Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions"))

    const result = await sdk.updateSDKSession("mode-refused", { permissionMode: "bypassPermissions", model: "model-x" })

    expect(resolve).not.toHaveBeenCalled()
    expect(state.permissionMode).toBe("default")
    expect(result).toMatchObject({ permissionMode: "default", permissionChange: null, appliedLive: ["model"], staged: [] })
    expect(streamBus.publishError).toHaveBeenCalledWith("mode-refused", expect.stringContaining("not launched with --dangerously-skip-permissions"))
    releaseQueryAfterMessages?.()
  })

  it("stores the mode in the switch response without approving asks under a different requested mode", async () => {
    const { sdk, state } = await liveSession("mode-fallback", [{ ...INIT, permissionMode: "plan" }], { permissionMode: "plan" })
    const resolve = vi.fn()
    state.pendingPermissions.set("req-bash", { requestId: "req-bash", toolName: "Bash", input: {}, toolUseId: "req-bash", timestamp: 0, resolve })
    setPermissionModeSpy!.mockResolvedValueOnce({ mode: "default" })

    const result = await sdk.updateSDKSession("mode-fallback", { permissionMode: "bypassPermissions" })

    expect(result).toMatchObject({ permissionMode: "default", permissionChange: { autoApproved: [] } })
    expect(state.permissionMode).toBe("default")
    expect(storedConfigs.get("mode-fallback.jsonl")).toEqual({ permissionMode: "default" })
    expect(resolve).not.toHaveBeenCalled()
    releaseQueryAfterMessages?.()
  })

  it("leaves asks the CLI wants a person to answer when the mode switches to bypassPermissions", async () => {
    const { sdk, state } = await liveSession("mode-explicit", [INIT])
    const plain = vi.fn()
    const explicit = vi.fn()
    state.pendingPermissions.set("plain", { requestId: "plain", toolName: "Bash", input: {}, toolUseId: "plain", timestamp: 0, resolve: plain })
    state.pendingPermissions.set("explicit", { requestId: "explicit", toolName: "Bash", input: {}, toolUseId: "explicit", timestamp: 0, suppressAlwaysAllowRule: true, decisionReason: "Dangerous rm operation on working directory", resolve: explicit })

    const result = await sdk.updateSDKSession("mode-explicit", { permissionMode: "bypassPermissions" })

    expect(plain).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
    expect(explicit).not.toHaveBeenCalled()
    expect(result.permissionChange?.autoApproved).toEqual([{ requestId: "plain", toolName: "Bash" }])
    releaseQueryAfterMessages?.()
  })

  it("switches to the mode the update asked for when the CLI reports the old one while the model changes", async () => {
    const { sdk, state } = await liveSession("mode-raced", [{ ...INIT, permissionMode: "bypassPermissions" }], { permissionMode: "bypassPermissions" })
    const resolve = vi.fn()
    state.pendingPermissions.set("req-bash", { requestId: "req-bash", toolName: "Bash", input: {}, toolUseId: "req-bash", timestamp: 0, resolve })
    // A status report from before the switch lands while setModel is awaited.
    setModelSpy!.mockImplementationOnce(async () => { state.permissionMode = "bypassPermissions" })

    await sdk.updateSDKSession("mode-raced", { permissionMode: "default", model: "model-x" })

    expect(setPermissionModeSpy).toHaveBeenCalledWith("default")
    expect(setPermissionModeSpy).not.toHaveBeenCalledWith("bypassPermissions")
    expect(resolve).not.toHaveBeenCalled()
    expect(state.permissionMode).toBe("default")
    releaseQueryAfterMessages?.()
  })

  it("keeps the asked-for mode for the next resume when the process exits during the switch", async () => {
    const streamBus = await import("../lib/streamBus")
    const { sdk, state } = await liveSession("mode-closing", [INIT])
    const resolve = vi.fn()
    state.pendingPermissions.set("req-bash", { requestId: "req-bash", toolName: "Bash", input: {}, toolUseId: "req-bash", timestamp: 0, resolve })
    // The SDK fails the request as the process exits, and ends the query just after.
    setPermissionModeSpy!.mockImplementationOnce(async () => {
      releaseQueryAfterMessages?.()
      throw new Error("Query closed before response received")
    })

    const result = await sdk.updateSDKSession("mode-closing", { permissionMode: "bypassPermissions" })

    expect(state.permissionMode).toBe("bypassPermissions")
    expect(result).toMatchObject({ permissionMode: "bypassPermissions", appliedLive: [], staged: ["permissionMode"] })
    expect(streamBus.publishError).not.toHaveBeenCalledWith("mode-closing", expect.stringContaining("kept its permission mode"))
    expect(resolve).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
  })

  it("approves only the asks pending before the switch was sent, as soon as it lands", async () => {
    const { sdk, state } = await liveSession("mode-snapshot", [INIT])
    const before = vi.fn()
    const duringSwitch = vi.fn()
    const afterSwitch = vi.fn()
    const ask = (requestId: string, resolve: () => void) => state.pendingPermissions.set(requestId, { requestId, toolName: "Bash", input: {}, toolUseId: requestId, timestamp: 0, resolve })
    ask("before", before)
    // The CLI may take the new mode and ask again before its answer arrives.
    setPermissionModeSpy!.mockImplementationOnce(async (mode: string) => {
      ask("during", duringSwitch)
      return { mode }
    })
    // An effort change follows the switch, and raises an ask while it is out.
    let answerFlags!: () => void
    applyFlagSettingsSpy!.mockImplementationOnce(() => new Promise<void>((resolve) => {
      ask("after", afterSwitch)
      answerFlags = resolve
    }))

    const update = sdk.updateSDKSession("mode-snapshot", { permissionMode: "bypassPermissions", effort: "low" })

    await waitUntil(() => before.mock.calls.length === 1)
    expect(before).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }))
    answerFlags()
    expect((await update).permissionChange?.autoApproved).toEqual([{ requestId: "before", toolName: "Bash" }])
    expect(duringSwitch).not.toHaveBeenCalled()
    expect(afterSwitch).not.toHaveBeenCalled()
    expect([...state.pendingPermissions.keys()]).toEqual(["during", "after"])
    releaseQueryAfterMessages?.()
  })

  it("leaves an ask the user's own ask rule forced for a person, and keeps the rule off the dashboard", async () => {
    const { sdk, state } = await liveSession("mode-ask-rule", [INIT])
    const canUseTool = captured.at(-1)!.options.canUseTool!
    const signal = new AbortController().signal
    const ruled = canUseTool("Bash", { command: "git push" }, { toolUseID: "ruled", signal, matchedAskRule: { source: "userSettings", toolName: "Bash", ruleContent: "git push:*" } })
    void canUseTool("Bash", { command: "ls" }, { toolUseID: "plain", signal })

    expect(sdk.getSDKPermissions("mode-ask-rule").some((request) => "matchedAskRule" in request)).toBe(false)
    const result = await sdk.updateSDKSession("mode-ask-rule", { permissionMode: "bypassPermissions" })

    expect(result.permissionChange?.autoApproved).toEqual([{ requestId: "plain", toolName: "Bash" }])
    expect([...state.pendingPermissions.keys()]).toEqual(["ruled"])
    sdk.resolvePermission("mode-ask-rule", "ruled", "deny")
    await expect(ruled).resolves.toMatchObject({ behavior: "deny" })
    releaseQueryAfterMessages?.()
  })

  it("leaves an edit outside the workspace waiting when the mode switches to acceptEdits", async () => {
    const { sdk, state } = await liveSession("mode-blocked-path", [INIT])
    const inside = vi.fn()
    const outside = vi.fn()
    state.pendingPermissions.set("inside", { requestId: "inside", toolName: "Edit", input: { file_path: "/tmp/a.ts" }, toolUseId: "inside", timestamp: 0, resolve: inside })
    state.pendingPermissions.set("outside", { requestId: "outside", toolName: "Write", input: { file_path: "/etc/hosts" }, toolUseId: "outside", timestamp: 0, blockedPath: "/etc/hosts", resolve: outside })

    const result = await sdk.updateSDKSession("mode-blocked-path", { permissionMode: "acceptEdits" })

    expect(result.permissionChange?.autoApproved).toEqual([{ requestId: "inside", toolName: "Edit" }])
    expect(outside).not.toHaveBeenCalled()
    expect([...state.pendingPermissions.keys()]).toEqual(["outside"])
    releaseQueryAfterMessages?.()
  })

  it("hands launch MCP servers to setMcpServers before the first change, so removed ones disconnect", async () => {
    const a = { command: "a" }
    const b = { command: "b" }
    const { sdk } = await liveSession("mcp-handoff", [INIT], { mcpConfig: JSON.stringify({ a, b }) })
    expect(captured[0].options.mcpServers).toEqual({ a, b })

    await sdk.updateSDKSession("mcp-handoff", { mcpConfig: JSON.stringify({ b }) })
    expect(setMcpServersSpy!.mock.calls).toEqual([[{ a, b }], [{ b }]])

    setMcpServersSpy!.mockClear()
    await sdk.updateSDKSession("mcp-handoff", { mcpConfig: null })
    expect(setMcpServersSpy!.mock.calls).toEqual([[{}]])
    releaseQueryAfterMessages?.()
  })

  describe("Cogpit's connections", () => {
    const given = { servers: [{ name: "mail", url: "http://127.0.0.1:1/mail" }], bearer: "launch", hostAccounts: true, hostServers: true, revision: "one", bind: () => {} }
    const picked = { mail: { command: "host" }, a: { command: "a" } }
    const launched = { type: "http", url: "http://127.0.0.1:1/mail", headers: { Authorization: "Bearer launch" }, timeout: 900_000 }
    afterEach(() => {
      connections.forAgent = () => null
      delivery.onCommandLine = false
      releaseQueryAfterMessages?.()
    })

    it("stand beside the picked servers, and win a shared name", async () => {
      connections.forAgent = () => given
      await liveSession("connections", [INIT], { mcpConfig: JSON.stringify(picked) })
      expect(captured[0].options.mcpServers).toEqual({ a: { command: "a" }, mail: launched })
      expect(captured[0].options).not.toHaveProperty("strictMcpConfig")
      expect(captured[0].options.settings).not.toHaveProperty("disableClaudeAiConnectors")
      expect(captured[0].options.env).not.toHaveProperty("COGPIT_CONNECTIONS_BEARER")
    })

    it("replace the picked servers, the host's and its accounts in a session that may not have them", async () => {
      connections.forAgent = () => ({ ...given, hostAccounts: false, hostServers: false })
      const { sdk } = await liveSession("limited", [INIT], { mcpConfig: JSON.stringify(picked) })
      expect(captured[0].options).toMatchObject({ mcpServers: { mail: launched }, strictMcpConfig: true, settings: { disableClaudeAiConnectors: true } })
      expect(captured[0].options.mcpServers).not.toHaveProperty("a")
      await sdk.updateSDKSession("limited", { mcpConfig: JSON.stringify({ a: { command: "a" } }) })
      expect(setMcpServersSpy!.mock.calls.at(-1)).toEqual([{ mail: launched }])
    })

    it("never put their bearer on a command line", async () => {
      connections.forAgent = () => given
      delivery.onCommandLine = true
      await liveSession("argv", [INIT])
      expect(JSON.stringify(captured[0].options.mcpServers)).not.toContain("launch")
      expect(captured[0].options.mcpServers).toMatchObject({ mail: { headers: { Authorization: "Bearer ${COGPIT_CONNECTIONS_BEARER}" } } })
      expect(captured[0].options.env).toMatchObject({ COGPIT_CONNECTIONS_BEARER: "launch" })
    })

    it("are out of date once they change, while nothing is at work", async () => {
      connections.forAgent = () => given
      const { sdk, state } = await liveSession("outdated", [INIT])
      expect(sdk.isSDKQueryLive(state)).toBe(true)
      state.running = false
      expect(hasOutdatedConnections(state)).toBe(false)
      connections.forAgent = () => ({ ...given, revision: "two" })
      expect(hasOutdatedConnections(state)).toBe(true)
      state.backgroundTasks = 1
      expect(hasOutdatedConnections(state)).toBe(false)
      state.backgroundTasks = 0
      state.running = true
      expect(hasOutdatedConnections(state)).toBe(false)
    })
  })

  it("chooses how MCP servers reach the CLI", async () => {
    await liveSession("mcp-delivery", [INIT])
    expect(["argv", "initialize"]).toContain(captured[0].options.mcpServersDelivery)
    releaseQueryAfterMessages?.()
  })

  // The exact input the CLI admitted, and the result it echoed, live on 2.1.326.
  const QUESTIONS = {
    questions: [
      { question: "Pick a color?", header: "Color", options: [{ label: "Red", description: "Choose red" }, { label: "Blue", description: "Choose blue" }], multiSelect: false },
      { question: "Pick a size?", header: "Size", options: [{ label: "Small", description: "Choose small" }, { label: "Large", description: "Choose large" }], multiSelect: false },
    ],
  }

  it("skips a question, annotated for a CLI that advertises it", async () => {
    const { sdk } = await liveSession("skip-annotated", [INIT])
    const result = captured[0].options.canUseTool!("AskUserQuestion", QUESTIONS, { toolUseID: "ask-1" })
    expect(sdk.resolveUserQuestion("skip-annotated", "ask-1", [], "skipped")).toEqual({ found: true })
    await expect(result).resolves.toEqual({
      behavior: "allow",
      updatedInput: {
        ...QUESTIONS,
        answers: { "Pick a color?": "The user skipped this question.", "Pick a size?": "The user skipped this question." },
        annotations: { "Pick a color?": { unanswered: "skipped" }, "Pick a size?": { unanswered: "skipped" } },
      },
    })
    releaseQueryAfterMessages?.()
  })

  it("answers every question with a chat reply, and leaves annotations out for a CLI without the capability", async () => {
    const { sdk } = await liveSession("reply-plain", [{ ...INIT, capabilities: [] }])
    const result = captured[0].options.canUseTool!("AskUserQuestion", QUESTIONS, { toolUseID: "ask-2" })
    expect(sdk.resolveUserQuestion("reply-plain", "ask-2", "make it teal", "replied_in_chat")).toEqual({ found: true })
    await expect(result).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...QUESTIONS, answers: { "Pick a color?": "make it teal", "Pick a size?": "make it teal" } },
    })
    releaseQueryAfterMessages?.()
  })

  it("follows a chat reply with the message the CLI waits for", async () => {
    const { sdk, state } = await liveSession("reply-chat", [INIT])
    const enqueue = vi.spyOn(state.messageStream!, "enqueue")
    const result = captured[0].options.canUseTool!("AskUserQuestion", QUESTIONS, { toolUseID: "ask-chat" })
    sdk.resolveUserQuestion("reply-chat", "ask-chat", "make it teal", "replied_in_chat")
    await expect(result).resolves.toMatchObject({ updatedInput: { annotations: { "Pick a color?": { unanswered: "replied_in_chat" } } } })
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: { role: "user", content: [{ type: "text", text: "make it teal" }] } }))
    releaseQueryAfterMessages?.()
  })

  it("refuses an empty chat reply and leaves the question waiting", async () => {
    const { sdk, state } = await liveSession("reply-empty", [INIT])
    void captured[0].options.canUseTool!("AskUserQuestion", QUESTIONS, { toolUseID: "ask-3" })
    expect(sdk.resolveUserQuestion("reply-empty", "ask-3", "  ", "replied_in_chat")).toEqual({ found: false })
    expect(state.pendingUserQuestions.has("ask-3")).toBe(true)
    releaseQueryAfterMessages?.()
  })

  it("tells viewers when a full disk cost the transcript lines", async () => {
    const streamBus = await import("../lib/streamBus")
    await liveSession("writes-lost", [INIT, {
      type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"], transcript_session_ids: ["writes-lost"], uuid: "u", session_id: "writes-lost",
    }])
    expect(streamBus.publishError).toHaveBeenCalledWith(
      "writes-lost",
      "The disk is full, so part of this session's transcript could not be saved. Resuming the session may miss part of the conversation. Free some space before you continue.",
    )
    releaseQueryAfterMessages?.()
  })

  it("names a lost settings write and a used-up quota", async () => {
    const { describeWritesLost } = await loadModule()
    expect(describeWritesLost({ error_code: "EDQUOT", lost: ["global_config"] }))
      .toBe("The disk quota is used up, so changes to the CLI's global settings file could not be saved. Free some space before you continue.")
  })

  it("warns about a sign-in ending within a week, and clears the warning when it no longer is", async () => {
    const streamBus = await import("../lib/streamBus")
    const soon = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString()
    const later = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    await liveSession("sign-in", [
      INIT,
      { type: "result", is_error: false, credential_expires_at: soon },
      { type: "result", is_error: false, credential_expires_at: later },
      { type: "result", is_error: false },
    ])
    expect(vi.mocked(streamBus.publishSignInEnd).mock.calls).toEqual([["sign-in", soon], ["sign-in", null]])
    releaseQueryAfterMessages?.()
  })
})
