// SHARED SESSION CORE: edit shared/session only; cogpit-memory copies are generated.
/**
 * Static facts about each agent CLI: how it names project directories and
 * session files, and which product capabilities it supports.
 *
 * This module is deliberately parser-free. It imports only `./types`, so a
 * caller that just needs a dirName codec — `server/sessionPaths.ts`, the
 * cogpit-memory CLI, a renderer route guard — does not drag the 40 KB Codex and
 * Copilot transcript parsers along with it. The parsing side of an agent lives
 * behind `AgentFormat` in `./agents`.
 *
 * Everything here is data or pure string math. Anything needing `node:fs` is an
 * `AgentStore` and lives in `server/agents/`, because `shared/` is bundled into
 * the renderer and must stay free of node builtins.
 */
import { AGENT_KINDS, type AgentKind } from "./types"
import { instanceDirName, instanceSessionId, splitInstanceDirName, splitInstanceSessionId } from "./instances"

export type { AgentKind } from "./types"
export { AGENT_KINDS } from "./types"

// ── Capabilities ────────────────────────────────────────────────────────────

/**
 * What a given agent can actually do. Every flag names a *capability*, never an
 * agent — `capabilities.worktrees`, never `kind === "claude"`. That is the whole
 * point: a fourth CLI adds one row here instead of a new arm in 40 conditionals.
 */
export interface AgentCapabilities {
  /** Launch a session in a worktree managed by its CLI. */
  readonly worktrees: boolean
  /** MCP server configuration can be passed at spawn time. */
  readonly mcp: boolean
  /** Takes MCP servers of Cogpit's own, chosen per session. */
  readonly connections: boolean
  /** `/slash` command discovery and expansion. */
  readonly slashCommands: boolean
  /** The Workflow tool writes run state Cogpit can read back. */
  readonly workflows: boolean
  /** Agent teams (multi-session teammates). */
  readonly agentTeams: boolean
  /** Sub-agent transcripts are written as separate readable files. */
  readonly subagentTranscripts: boolean
  /**
   * Whether a sub-agent can itself own sub-agents that are addressed under its
   * own session id. When false, every descendant is filed under the root
   * session, so listing the root's children already yields the whole tree.
   */
  readonly nestedSubagents: boolean
  /** Sessions can be shared with a guest through a passphrase link. */
  readonly sharing: boolean
  /**
   * How a long-running goal is tracked: read back from the transcript and set
   * with a slash command, through the CLI's own goal API, or not at all.
   */
  readonly goals: "transcript" | "thread-api" | false
  /** Transcript-rewinding undo is available. */
  readonly undo: boolean
  /** Undo history is persisted, so redo and branches work. */
  readonly redo: boolean
  /** The CLI exposes its own rewind RPC (used instead of replaying edits). */
  readonly nativeRewind: boolean
  /** The CLI checkpoints files itself, so undo can restore them natively. */
  readonly fileCheckpoints: boolean
  /**
   * A reasoning-effort ladder applies by default. When false, effort levels
   * exist only for models whose live catalog entry advertises them.
   */
  readonly reasoningEffort: boolean
  readonly configurableContextWindow: boolean
  /** A faster/priority service tier can be requested. */
  readonly fastTier: boolean
  /**
   * The CLI can carry a session past a spent session allowance by continuing at
   * lower priority, spending the weekly allowance to do it. The mode is reached
   * only from the CLI's own terminal UI — no flag, no setting, and nothing on
   * the programmatic interface Cogpit drives — so the hand-off is all Cogpit
   * can offer. Never true for an agent billed per request, which has no
   * allowance to run out of in the first place.
   */
  readonly lowPriorityInTerminal: boolean
  /**
   * Images may be attached when the selected model's catalog entry says nothing
   * about its input modalities. When false, vision has to be advertised.
   */
  readonly imageInput: boolean
  /** A message can be delivered into an already-running turn. */
  readonly midTurnSteering: boolean
  /** Shared informational input can join active work at the provider's next opportunity. */
  readonly activeNotifications: boolean
  /** The whole session can be shut down from the composer. */
  readonly stopSession: boolean
  /** Maximum-effort orchestration mode, pinned to the top effort level. */
  readonly ultracode: boolean
  /** Remaining context can be computed from the transcript. */
  readonly contextWindow: boolean
  /**
   * A session may be driven by a process Cogpit did not start, in which case it
   * is view-only.
   */
  readonly externalProcesses: boolean
  /** Several logins are managed by a switcher tool Cogpit can drive. */
  readonly accountSwitching: boolean
  /** The transcript records model substitutions the composer surfaces. */
  readonly modelFallbackNotices: boolean
  /** Whether an unattended "auto" permission mode can be offered. */
  readonly autoPermissionMode: "never" | "per-model" | "always"
  readonly toolPermissionRules: boolean
  /** Whether composer settings take effect immediately or on the next turn. */
  readonly settingsApply: "live" | "next-turn"
  /**
   * Where turn liveness is read for listings and notifications: the transcript
   * tail, or the runtime's own turn state for a CLI whose transcript lags it.
   */
  readonly turnLiveness: "transcript" | "runtime"
  /** Branching is a fork RPC on the CLI rather than a copied and cut transcript. */
  readonly nativeFork: boolean
  /** A title can be given to a session when it is created. */
  readonly namedSessions: boolean
  /**
   * A question the agent asked can be skipped, or set aside by a chat message,
   * and the agent is told which.
   */
  readonly skipQuestions: boolean
}

// ── Descriptor ──────────────────────────────────────────────────────────────

export interface AgentDirNameCodec {
  /**
   * True when `decode(encode(cwd))` can differ from `cwd`, so a caller holding
   * the real dirName must pass it along rather than recompute it.
   */
  readonly lossy: boolean
  /** True when `dirName` belongs to this agent. */
  owns(dirName: string | null | undefined): boolean
  /** True when `dirName` is a name `encode` produces, rather than one this agent merely owns. */
  recognizes(dirName: string): boolean
  /** Encode a project path as this agent's dirName. */
  encode(cwd: string): string
  /** Decode one of this agent's dirNames back to a project path. */
  decode(dirName: string): string | null
}

export interface AgentSessionFileCodec {
  /** Path of a session's transcript, relative to this agent's sessions root. */
  name(sessionId: string, at?: Date): string
  /** Inverse of `name`: recover the session id, or null if unrecognised. */
  sessionId(fileName: string): string | null
  /**
   * The identifier a URL carries for this transcript. Agents whose on-disk name
   * is rebuildable from the id shorten to it; the rest keep the relative path,
   * because a date-nested rollout cannot be recovered from its uuid alone.
   */
  urlId(fileName: string): string
  /** Exact inverse of `urlId`. */
  fileNameFromUrlId(urlId: string): string
  /**
   * The top-level session a transcript belongs to, so a sub-agent or workflow
   * transcript answers with the session that spawned it. Takes the file's
   * canonical path — symlinks resolved, `/`-separated — relative to the
   * project directory where the agent has one on disk, to the sessions root
   * otherwise; `AgentStore.transcriptRoot` produces exactly that. Null for a
   * path that could step outside it or names no session.
   */
  transcriptRoot(relativePath: string): TranscriptRoot | null
}

/** The top-level session a transcript belongs to. */
export interface TranscriptRoot {
  /** Lowercased. */
  rootSessionId: string
  /** False for a sub-agent's or workflow's transcript filed under that session. */
  isRootTranscript: boolean
}

export interface AgentResumeCodec {
  /** Copy-pasteable shell command that reopens the session in a terminal. */
  command(sessionId: string, cwd?: string): string
  /** argv handed to `binName` when Cogpit spawns the resume itself. */
  args(sessionId: string): readonly string[]
}

// ── CLI install facts ───────────────────────────────────────────────────────

export interface AgentHomebrewFormula {
  readonly name: string
  /** Casks ship a prebuilt app and need `brew upgrade --cask`. */
  readonly cask: boolean
}

export interface AgentSelfUpdate {
  /** argv appended to `binName` to make the CLI update itself. */
  readonly args: readonly string[]
  /**
   * Whether a resolved binary path belongs to a self-managing install.
   *
   * Paths arrive lowercased and forward-slashed, because the caller normalises
   * every candidate before any predicate runs — these are written against that
   * form and comparing a raw Windows path here would never match.
   */
  matches(normalizedPath: string): boolean
}

/** Where a newcomer learns to install a CLI, and the one command that does it. */
export interface AgentInstallGuide {
  /** The CLI's official install page. */
  readonly page: string
  /** A command to paste into a terminal on `platform`. */
  command(platform: string): string
}

/** What a CLI's own sign-in status command printed. */
export interface AgentSignInReport {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * How a CLI gets an account, and how Cogpit can tell whether it has one without
 * ever calling a model. Every check here reads local state only.
 */
export interface AgentSignIn {
  /** argv appended to the binary to start the CLI's own sign-in. */
  readonly args: readonly string[]
  /** Environment variables whose presence alone gives the CLI an account. */
  readonly envVars: readonly string[]
  /** argv that makes the CLI report its sign-in state offline; null when it has none. */
  readonly statusArgs: readonly string[] | null
  /** Reads that report: `"unknown"` whenever it does not say plainly. */
  readStatus(report: AgentSignInReport): boolean | "unknown"
}

/**
 * A mode the CLI turns on only in its own interactive terminal, refusing it to
 * every programmatic launch Cogpit makes. Cogpit can still start a session in
 * it, by running the CLI in the terminal panel instead of driving it.
 */
export interface AgentTerminalMode {
  /** Environment that asks the CLI for the mode. */
  readonly env: Readonly<Record<string, string>>
  /** argv that starts a new session under an id Cogpit chose. */
  newSession(sessionId: string): string[]
  /** argv every launch carries: the settings Cogpit gives its own sessions. */
  readonly settingsArgs: readonly string[]
  /** argv that submits a first prompt, kept apart from the flags before it. */
  prompt(text: string): string[]
  /** What the mode needs that a person may not have, said where it is turned on. */
  readonly requirement: string
}

/** How a CLI shows up in the machine's process listing. */
export interface AgentProcessMatch {
  /**
   * `"command"`: any command line naming the binary is this CLI, launchers and
   * helpers included. `"executable"`: only a process whose executable is the
   * binary, for a name too common to match loosely.
   */
  readonly by: "command" | "executable"
  /** The session a resumed process was started with, read from its command line. */
  sessionIdFromCommand(command: string): string | null
}

/**
 * Everything Cogpit needs to find, version and upgrade one CLI, plus where that
 * CLI keeps its own state. Cogpit drives whatever the user installed, so all of
 * this is discovery, never assumption — the one exception being a CLI that
 * Cogpit's own dependencies happen to ship a copy of.
 */
export interface AgentCli {
  /** npm package publishing this CLI. */
  readonly packageName: string
  readonly homebrew: AgentHomebrewFormula | null
  readonly wingetId: string | null
  /** argv that makes the CLI print its version. */
  readonly versionArgs: readonly string[]
  readonly selfUpdate: AgentSelfUpdate | null
  /**
   * Whether an SDK in Cogpit's dependency tree vendors its own copy of this
   * CLI. That is the only case where there is more than one binary to choose
   * from, so it is what enables the executable picker.
   */
  readonly bundledBySdk: boolean
  /** Directory holding the CLI's own state, relative to the user's home. */
  readonly homeDirName: string
  /** Environment variable overriding that directory, if the CLI has one. */
  readonly homeEnvVar: string | null
  readonly sdkHomeEnvVar?: string
  /** The native session ID this CLI supplies to its shell commands. */
  readonly sessionIdEnvVar?: string
  /**
   * Folder inside the home whose existence proves the CLI has been used: where
   * it keeps session history. The home alone proves less, because a CLI creates
   * it the first time it runs for any reason, even to report its sign-in.
   */
  readonly installMarker: string
  /**
   * Whether Cogpit can locate this home on its own. Claude's is a user-chosen
   * path stored in Cogpit's own configuration, so it cannot be discovered when
   * that configuration is missing; the rest sit at a fixed, env-overridable
   * location and can be found on a first run.
   */
  readonly requiresConfiguration?: boolean
  readonly homeIsDiscoverable: boolean
  /**
   * Variables a provider-account instance sets for this CLI, in its sessions
   * and its sign-in alike, so the sign-in stays in the instance's own home
   * instead of a store every profile on the machine shares.
   */
  readonly instanceEnv?: Readonly<Record<string, string>>
  readonly process: AgentProcessMatch
  /** Null for an agent Cogpit is told how to launch rather than one a person installs. */
  readonly install: AgentInstallGuide | null
  readonly signIn: AgentSignIn | null
  /** Code Mode, which runs only in the CLI's own terminal; null for a CLI without one. */
  readonly codeMode: AgentTerminalMode | null
}

// ── Config-file layout ──────────────────────────────────────────────────────

export type AgentConfigScope = "global" | "project"

export interface AgentConfigFile {
  /**
   * `"scope"` places the file beside the config root — in the user's home
   * directory or at the project root — and `"root"` places it inside it.
   */
  readonly in: "scope" | "root"
  /** Path relative to whichever of those two directories `in` names. */
  readonly path: string
  /** Scopes at which this file exists. */
  readonly scopes: readonly AgentConfigScope[]
  /** Tree label; defaults to `path`. */
  readonly label?: string
  /** Read only when none of the agent's other instruction files exist at that scope. */
  readonly fallback?: true
}

/**
 * Where a CLI reads its instructions, settings and extensions from. Drives the
 * config browser, so an agent missing a row here is an agent the user cannot
 * configure through Cogpit at all.
 */
export interface AgentConfigLayout {
  /** Directory the CLI reads config from, under the home or a project root. */
  readonly rootDirName: string
  readonly instructions: readonly AgentConfigFile[]
  readonly settings: readonly AgentConfigFile[]
  /** Directories inside the config root; null when the CLI has no such concept. */
  readonly skillsDir: string | null
  readonly agentsDir: string | null
  /** Codex calls these "prompts". */
  readonly commandsDir: string | null
  /** Global-only theme directory, if the CLI has one. */
  readonly themesDir: string | null
  /** Global-only installed-plugin tree, if the CLI has one. */
  readonly pluginsDir: string | null
}

// ── Context window ──────────────────────────────────────────────────────────

export interface AgentContextWindow {
  /** Window assumed for a model with no entry in `limits`. */
  readonly defaultLimit: number
  /** Model-id substrings with a different window; first match wins. */
  readonly limits: readonly { readonly match: string; readonly limit: number }[]
  /**
   * Headroom the CLI reserves before it auto-compacts. Zero for a CLI that
   * decides its own compaction point, so applying another's reserve would
   * report a session as nearly full while it still has room.
   */
  readonly compactBuffer: number
  /** Model-id marker requesting an extended window, if the CLI has one. */
  readonly extendedContext: { readonly marker: string; readonly limit: number } | null
}

// ── Launch arguments ────────────────────────────────────────────────────────

/**
 * Cogpit's access picker, as it crosses the wire. Every field is optional
 * because it arrives from a client that may be older than the server; each
 * agent maps it onto its own policy vocabulary.
 */
export interface PermissionsConfig {
  mode?: string
  allowedTools?: string[]
  disallowedTools?: string[]
}

/**
 * argv Cogpit appends to `binName` when it launches a turn. Each function
 * returns an empty array when the setting was not chosen, so call sites spread
 * them unconditionally.
 */
export interface AgentLaunchArgs {
  /** Translate the access picker into this CLI's own policy flags. */
  permissions(permissions?: PermissionsConfig): string[]
  model(model?: string): string[]
  effort(effort?: string): string[]
  fastTier(enabled?: boolean): string[]
}

/**
 * The wire values a "fast mode" request carries.
 *
 * An agent Cogpit drives two ways can want two different spellings of the same
 * intent, and they are recorded separately rather than merged, because only the
 * CLI itself can say which is right.
 */
export interface AgentServiceTier {
  /** `serviceTier` sent over a persistent RPC/app-server connection. */
  readonly appServerValue: string
  /** `service_tier` written into the CLI's own config when it is spawned. */
  readonly cliConfigValue: string
}

// ── Model catalog ───────────────────────────────────────────────────────────

export interface EffortOption {
  value: string
  label: string
  description?: string
}

export interface ServiceTierOption {
  value: string
  label: string
  description?: string
}

/** One row of a model picker, and one entry of the `/api/models` catalog. */
export interface ModelOption {
  value: string
  label: string
  description?: string
  /** Canonical wire model id this option resolves to (`""` is the default). */
  resolvedModel?: string
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: EffortOption[]
  inputModalities?: string[]
  supportsPersonality?: boolean
  serviceTiers?: ServiceTierOption[]
  availabilityMessage?: string
  supportsEffort?: boolean
  supportsAdaptiveThinking?: boolean
  supportsAutoMode?: boolean
}

export interface AgentDescriptor {
  readonly kind: AgentKind
  /** Human-facing product name. */
  readonly displayName: string
  /**
   * Where a person turns off model training on their chats in the account this
   * agent signs in with, said as a step for them to take; null when none is known.
   */
  readonly modelTraining: string | null
  /** Executable name, as invoked on PATH. */
  readonly binName: string
  readonly dirName: AgentDirNameCodec
  readonly sessionFile: AgentSessionFileCodec
  /** Folder inside a project where the CLI cuts its worktrees; null when they live elsewhere. */
  readonly projectWorktreeDir: string | null
  /**
   * Whether header metadata is complete after reading only the first bytes of a
   * transcript. False when an exact line count or the last user message matters
   * and nothing short of a full read can produce them, which is what makes a
   * partial head read a false economy for that agent.
   */
  readonly metadataFromHead: boolean
  readonly resume: AgentResumeCodec
  readonly launchArgs: AgentLaunchArgs
  /** Null for an agent with no faster tier, or one that asks for it some other way. */
  readonly serviceTier: AgentServiceTier | null
  readonly cli: AgentCli
  readonly config: AgentConfigLayout
  readonly contextWindow: AgentContextWindow
  readonly capabilities: AgentCapabilities
}

// ── dirName encodings ───────────────────────────────────────────────────────

const SESSION_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const SESSION_UUID_RE = new RegExp(`^${SESSION_UUID}$`, "i")

/**
 * URL-safe base64 without padding. Codex and Copilot both address projects by
 * their absolute path, which has to survive being a single directory name.
 */
function encodeBase64DirName(prefix: string, cwd: string): string {
  const bytes = new TextEncoder().encode(cwd)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  return `${prefix}${encoded}`
}

function decodeBase64DirName(prefix: string, dirName: string): string | null {
  if (!dirName.startsWith(prefix)) return null
  try {
    const encoded = dirName.slice(prefix.length).replace(/-/g, "+").replace(/_/g, "/")
    const binary = atob(encoded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

function base64DirNameCodec(prefix: string): AgentDirNameCodec {
  return {
    lossy: false,
    owns: (dirName) => typeof dirName === "string" && dirName.startsWith(prefix),
    recognizes: (dirName) => {
      const cwd = decodeBase64DirName(prefix, dirName)
      return cwd !== null && cwd !== "" && encodeBase64DirName(prefix, cwd) === dirName
    },
    encode: (cwd) => encodeBase64DirName(prefix, cwd),
    decode: (dirName) => decodeBase64DirName(prefix, dirName),
  }
}

/**
 * The trailing-uuid grammar Claude and Codex transcripts share, also matching
 * the `.jsonl.zst` a transcript is compressed to.
 */
function sessionIdFromJsonlName(fileName: string): string | null {
  const match = new RegExp(`(${SESSION_UUID})\\.jsonl(?:\\.zst)?$`, "i").exec(fileName)
  return match ? match[1] : null
}

/** The root of a transcript that is a session of its own. */
function ownTranscriptRoot(sessionId: string | null | undefined): TranscriptRoot | null {
  return sessionId ? { rootSessionId: sessionId.toLowerCase(), isRootTranscript: true } : null
}

/** The segments of a relative transcript path, or null when one could climb or re-root it. */
function plainPathSegments(relativePath: string): string[] | null {
  const segments = relativePath.split("/")
  const plain = segments.every((segment) =>
    segment !== "" && segment !== "." && segment !== ".." && !segment.includes("\\"))
  return plain ? segments : null
}

/**
 * URL form for an agent whose transcript path is already URL-safe: drop the
 * extension and put it back. Dropping it happens to yield the session id for a
 * top-level transcript, while keeping the relative path a nested one needs —
 * `<parent>/subagents/agent-<id>.jsonl` and a date-nested rollout both survive.
 */
const jsonlPathUrlCodec = {
  urlId: (fileName: string) => fileName.replace(/\.jsonl$/, ""),
  fileNameFromUrlId: (urlId: string) => urlId.endsWith(".jsonl") ? urlId : `${urlId}.jsonl`,
}

/** Single-quote a path so it survives a copy-paste into a POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** `["--flag", value]` when the setting was chosen, nothing when it was not. */
function flag(name: string, value?: string): string[] {
  return value ? [name, value] : []
}

/** First capture of `pattern` in `command`, or null. */
function commandCapture(command: string, pattern: RegExp): string | null {
  return pattern.exec(command)?.[1] ?? null
}

/** Session ids as they appear in argv: a UUID, matched loosely by shape. */
const ARGV_SESSION_ID = "[0-9a-f-]{36}"

/** The executable of a command line, without its directory. */
function commandExecutableName(command: string): string {
  const match = /^(?:"([^"]+)"(?=\s|$)|'([^']+)'(?=\s|$)|(\S+))/.exec(command.trimStart())
  const executable = match?.[1] ?? match?.[2] ?? match?.[3] ?? ""
  return executable.split(/[\\/]/).pop() ?? ""
}

/** True when a process listing's command line belongs to this CLI. */
export function matchesAgentProcess(descriptor: AgentDescriptor, command: string): boolean {
  if (descriptor.cli.process.by === "executable") {
    return new RegExp(`^${descriptor.binName}(?:\\.exe)?$`, "i").test(commandExecutableName(command))
  }
  return command.includes(descriptor.binName)
}

/** The `Win32_Process` name filter that lists this CLI, for `Get-CimInstance`. */
export function windowsProcessNameFilter(descriptor: AgentDescriptor): string {
  return descriptor.cli.process.by === "executable"
    ? `name = '${descriptor.binName}.exe'`
    : `name like '%${descriptor.binName}%'`
}

export const CODEX_DIR_PREFIX = "codex__"
export const COPILOT_DIR_PREFIX = "copilot__"

// ── Claude ──────────────────────────────────────────────────────────────────

/** Modes the Claude CLI accepts after `--permission-mode`. */
const CLAUDE_PERMISSION_MODES = new Set(["default", "plan", "acceptEdits", "dontAsk", "auto"])

/** Directories beside `<session>.jsonl`, under `<session>/`, holding its sub-agents' and workflows' files. */
const CLAUDE_SESSION_CHILD_DIRS = new Set(["subagents", "workflows"])

function claudeTranscriptRoot(relativePath: string): TranscriptRoot | null {
  const segments = plainPathSegments(relativePath)
  if (!segments) return null
  const [root, childDir] = segments
  if (segments.length === 1) {
    const sessionId = root.replace(/\.jsonl$/, "")
    return sessionId !== root && isSessionUuid(sessionId) ? ownTranscriptRoot(sessionId) : null
  }
  return segments.length > 2 && CLAUDE_SESSION_CHILD_DIRS.has(childDir) && isSessionUuid(root)
    ? { rootSessionId: root.toLowerCase(), isRootTranscript: false }
    : null
}

const claude: AgentDescriptor = {
  kind: "claude",
  displayName: "Claude Code",
  modelTraining: "in Claude, Settings → Privacy → Help improve Claude off",
  binName: "claude",
  dirName: {
    lossy: true,
    // Claude has no prefix: it owns every dirName no other agent claims. The
    // registry checks the prefixed agents first, so this is only ever reached
    // as the terminal arm.
    owns: (dirName) =>
      typeof dirName === "string"
      && !dirName.startsWith(CODEX_DIR_PREFIX)
      && !dirName.startsWith(COPILOT_DIR_PREFIX),
    // An absolute path starts with `/` or `\` (`-`) or a drive (`C:\` → `C--`); a bare drive (`C:`) is `C-`.
    recognizes: (dirName) => /^(?:(?:-|[A-Za-z]--)[A-Za-z0-9-]*|[A-Za-z]-)$/.test(dirName),
    /**
     * Claude Code's own convention: every character outside `[A-Za-z0-9]`
     * becomes `-`, so `/Users/x/proj` and `C:\Users\x\proj` both collapse into a
     * flat name under `~/.claude/projects`.
     */
    encode: (cwd) => {
      const trimmed = cwd.replace(/[\\/]+$/, "")
      // Stripping the separator of a drive root (`C:\`) would leave `C:`, which
      // Claude Code does not record: it names that directory `C--`.
      const isDriveRoot = trimmed !== cwd && /^[A-Za-z]:$/.test(trimmed)
      return (isDriveRoot ? cwd.slice(0, trimmed.length + 1) : trimmed || cwd).replace(/[^a-zA-Z0-9]/g, "-")
    },
    /**
     * Best-effort inverse. The encoding is lossy — a literal `-` is
     * indistinguishable from a separator — so a caller that can read the
     * session's recorded `cwd` should always prefer that.
     */
    decode: (dirName) => {
      const windowsDrive = /^([A-Za-z])--(.*)$/.exec(dirName)
      if (windowsDrive) return `${windowsDrive[1]}:\\${windowsDrive[2].replace(/-/g, "\\")}`
      return "/" + dirName.replace(/^-/, "").replace(/-/g, "/")
    },
  },
  projectWorktreeDir: ".claude/worktrees",
  sessionFile: {
    name: (sessionId) => `${sessionId}.jsonl`,
    sessionId: sessionIdFromJsonlName,
    ...jsonlPathUrlCodec,
    transcriptRoot: claudeTranscriptRoot,
  },
  metadataFromHead: true,
  resume: {
    command: (sessionId) => `claude --resume ${sessionId}`,
    args: (sessionId) => ["--resume", sessionId],
  },
  launchArgs: {
    permissions: (permissions) => {
      // As flags, a missing mode starts the CLI asking first. A session the SDK
      // runtime starts without one runs in bypass instead (server/sdk-session.ts).
      if (!permissions?.mode) return ["--permission-mode", "default"]
      // Full access still keeps the tools the user denied outright.
      const denied = (permissions.disallowedTools ?? []).flatMap((tool) => ["--disallowedTools", tool])
      if (permissions.mode === "bypassPermissions") return ["--dangerously-skip-permissions", ...denied]
      return [
        ...(CLAUDE_PERMISSION_MODES.has(permissions.mode)
          ? ["--permission-mode", permissions.mode]
          : []),
        ...(permissions.allowedTools ?? []).flatMap((tool) => ["--allowedTools", tool]),
        ...denied,
      ]
    },
    model: (model) => flag("--model", model),
    effort: (effort) => flag("--effort", effort),
    // Claude's faster tier is a setting on the live Agent SDK query, not a flag.
    fastTier: () => [],
  },
  serviceTier: null,
  cli: {
    packageName: "@anthropic-ai/claude-code",
    homebrew: { name: "claude-code", cask: false },
    wingetId: null,
    versionArgs: ["--version"],
    selfUpdate: {
      args: ["update"],
      matches: (path) =>
        path.endsWith("/.local/bin/claude")
        || path.endsWith("/.local/bin/claude.exe")
        || path.includes("/.local/share/claude/"),
    },
    bundledBySdk: true,
    homeDirName: ".claude",
    homeEnvVar: null,
    sdkHomeEnvVar: "CLAUDE_CONFIG_DIR",
    installMarker: "projects",
    homeIsDiscoverable: false,
    process: {
      by: "command",
      sessionIdFromCommand: (command) =>
        commandCapture(command, new RegExp(`--resume(?:=|\\s+)(${ARGV_SESSION_ID})`))
        ?? commandCapture(command, new RegExp(`--session-id(?:=|\\s+)(${ARGV_SESSION_ID})`)),
    },
    install: {
      page: "https://code.claude.com/docs/en/setup",
      command: (platform) => platform === "win32"
        ? "irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash",
    },
    signIn: {
      args: ["auth", "login"],
      envVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
      statusArgs: ["auth", "status", "--json"],
      // Exits 1 while signed out, so the JSON is the answer, not the exit code.
      readStatus: ({ stdout }) => {
        try {
          const { loggedIn } = JSON.parse(stdout) as { loggedIn?: unknown }
          return typeof loggedIn === "boolean" ? loggedIn : "unknown"
        } catch {
          return "unknown"
        }
      },
    },
    codeMode: {
      env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
      newSession: (sessionId) => ["--session-id", sessionId],
      // The same layer server/sdk-session.ts gives the sessions it starts.
      settingsArgs: ["--settings", JSON.stringify({ autoCompactEnabled: true })],
      prompt: (text) => ["--", text],
      requirement: "It needs Opus 5.5, Sonnet 5.5 or a later model.",
    },
  },
  config: {
    rootDirName: ".claude",
    instructions: [
      { in: "scope", path: "CLAUDE.md", scopes: ["global", "project"] },
      { in: "root", path: "CLAUDE.md", label: ".claude/CLAUDE.md", scopes: ["project"] },
      { in: "scope", path: "AGENTS.md", scopes: ["project"], fallback: true },
    ],
    settings: [
      { in: "root", path: "settings.json", scopes: ["global"] },
      { in: "root", path: "settings.local.json", scopes: ["project"] },
    ],
    skillsDir: "skills",
    agentsDir: "agents",
    commandsDir: "commands",
    themesDir: "themes",
    pluginsDir: "plugins",
  },
  contextWindow: {
    // Anything not listed is treated as current-generation, so a model released
    // after this table was written reports the larger window rather than a
    // stale small one. Limits are LiteLLM `max_input_tokens`, the same table the
    // cost code prices against. Deliberately not family-based: sonnet-4-5 is
    // 200k while sonnet-4-6 is 1M.
    defaultLimit: 1_000_000,
    limits: [
      { match: "claude-haiku-4-5", limit: 200_000 },
      { match: "claude-haiku-4-1", limit: 200_000 },
      { match: "claude-sonnet-4-5", limit: 200_000 },
      { match: "claude-opus-4-5", limit: 200_000 },
      { match: "claude-opus-4-1", limit: 200_000 },
    ],
    compactBuffer: 33_000,
    extendedContext: { marker: "[1m]", limit: 1_000_000 },
  },
  capabilities: {
    worktrees: true,
    mcp: true,
    connections: true,
    slashCommands: true,
    workflows: true,
    agentTeams: true,
    subagentTranscripts: true,
    nestedSubagents: false,
    sharing: true,
    goals: "transcript",
    undo: true,
    redo: true,
    nativeRewind: false,
    fileCheckpoints: true,
    reasoningEffort: true,
    configurableContextWindow: false,
    fastTier: true,
    lowPriorityInTerminal: true,
    imageInput: true,
    midTurnSteering: true,
    activeNotifications: true,
    stopSession: true,
    ultracode: true,
    contextWindow: true,
    externalProcesses: false,
    accountSwitching: true,
    modelFallbackNotices: true,
    autoPermissionMode: "per-model",
    toolPermissionRules: true,
    settingsApply: "live",
    turnLiveness: "transcript",
    nativeFork: false,
    namedSessions: true,
    skipQuestions: true,
  },
}

// ── Codex ───────────────────────────────────────────────────────────────────

/**
 * Codex is driven two ways, and the two transports were given different wire
 * values for the same "fast mode" request: the app-server connection sends
 * `serviceTier: "priority"`, while a spawned `codex exec` is configured with
 * `service_tier="fast"`. That disagreement predates this table and cannot be
 * settled without a live CLI to try both against, so both spellings are
 * preserved verbatim and declared side by side instead of one being picked
 * silently. Once someone can verify which the CLI actually honours, this
 * collapses to a single value.
 */
const CODEX_SERVICE_TIER: AgentServiceTier = {
  appServerValue: "priority",
  cliConfigValue: "fast",
}

const codex: AgentDescriptor = {
  kind: "codex",
  displayName: "Codex",
  modelTraining: "in ChatGPT, Settings → Data controls → Improve the model for everyone off",
  binName: "codex",
  dirName: base64DirNameCodec(CODEX_DIR_PREFIX),
  projectWorktreeDir: null,
  sessionFile: {
    /**
     * Codex nests rollouts by local date:
     * `YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<sessionId>.jsonl`.
     */
    name: (sessionId, at = new Date()) => {
      const year = String(at.getFullYear())
      const month = String(at.getMonth() + 1).padStart(2, "0")
      const day = String(at.getDate()).padStart(2, "0")
      const hour = String(at.getHours()).padStart(2, "0")
      const minute = String(at.getMinutes()).padStart(2, "0")
      const second = String(at.getSeconds()).padStart(2, "0")
      return `${year}/${month}/${day}/rollout-${year}-${month}-${day}T${hour}-${minute}-${second}-${sessionId}.jsonl`
    },
    sessionId: sessionIdFromJsonlName,
    // The date nesting is unrecoverable from the id, so the URL keeps the path.
    ...jsonlPathUrlCodec,
    // A sub-agent is a rollout of its own, linked to its parent only in its header.
    transcriptRoot: (relativePath) =>
      plainPathSegments(relativePath) ? ownTranscriptRoot(sessionIdFromJsonlName(relativePath)) : null,
  },
  // A rollout's header carries no turn count and no last user message; both
  // only settle at the end of the file.
  metadataFromHead: false,
  resume: {
    command: (sessionId, cwd) => cwd
      ? `codex -C ${shellQuote(cwd)} resume ${sessionId}`
      : `codex resume ${sessionId}`,
    args: (sessionId) => ["resume", sessionId],
  },
  launchArgs: {
    permissions: (permissions) => {
      const mode = permissions?.mode || "default"
      if (mode === "bypassPermissions") return ["--dangerously-bypass-approvals-and-sandbox"]
      if (mode === "auto") return ["--approve-for-me"]
      // `codex exec` is non-interactive, so it cannot present an approval
      // prompt. Keep execution inside a sandbox and return denied operations to
      // the model instead of silently granting full machine access. The
      // app-server adapter upgrades this to interactive approvals when it owns
      // the live thread.
      return [
        "--sandbox",
        mode === "plan" ? "read-only" : "workspace-write",
        "-c",
        'approval_policy="never"',
      ]
    },
    model: (model) => flag("-m", model),
    effort: (effort) => effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : [],
    fastTier: (enabled) => enabled
      ? [
          "-c",
          `service_tier=${JSON.stringify(CODEX_SERVICE_TIER.cliConfigValue)}`,
          "--enable",
          "fast_mode",
        ]
      : [],
  },
  serviceTier: CODEX_SERVICE_TIER,
  cli: {
    packageName: "@openai/codex",
    homebrew: { name: "codex", cask: false },
    wingetId: null,
    versionArgs: ["--version"],
    // Codex ships no self-updater; a hand-placed binary has to be replaced by
    // whatever put it there.
    selfUpdate: null,
    bundledBySdk: false,
    homeDirName: ".codex",
    homeEnvVar: "CODEX_HOME",
    sessionIdEnvVar: "CODEX_THREAD_ID",
    installMarker: "sessions",
    homeIsDiscoverable: true,
    process: {
      by: "command",
      sessionIdFromCommand: (command) => commandCapture(
        command,
        new RegExp(`codex(?:\\s+\\S+)*\\s+exec\\s+resume\\s+(${ARGV_SESSION_ID})`),
      ),
    },
    install: {
      page: "https://developers.openai.com/codex/cli",
      command: () => "npm install -g @openai/codex",
    },
    signIn: {
      args: ["login"],
      envVars: [],
      statusArgs: ["login", "status"],
      // Exits 0 when signed in; "Not logged in" with a non-zero code when not.
      readStatus: ({ code, stdout, stderr }) => {
        if (code === 0) return true
        return /not logged in/i.test(`${stdout}\n${stderr}`) ? false : "unknown"
      },
    },
    codeMode: null,
  },
  config: {
    rootDirName: ".codex",
    instructions: [{ in: "scope", path: "AGENTS.md", scopes: ["global", "project"] }],
    settings: [{ in: "root", path: "config.toml", scopes: ["global", "project"] }],
    skillsDir: "skills",
    agentsDir: "agents",
    commandsDir: "prompts",
    themesDir: null,
    pluginsDir: null,
  },
  contextWindow: {
    // The GPT-5 family window. A rollout that reports `model_context_window`
    // overrides this; it is only the fallback for a model Cogpit has not seen.
    defaultLimit: 272_000,
    limits: [],
    // Codex decides its own compaction point and never publishes a reserve.
    compactBuffer: 0,
    extendedContext: null,
  },
  capabilities: {
    worktrees: true,
    mcp: false,
    connections: true,
    slashCommands: false,
    workflows: false,
    agentTeams: false,
    subagentTranscripts: true,
    nestedSubagents: true,
    sharing: true,
    goals: "thread-api",
    undo: true,
    redo: true,
    nativeRewind: false,
    fileCheckpoints: false,
    reasoningEffort: true,
    configurableContextWindow: true,
    fastTier: true,
    lowPriorityInTerminal: false,
    imageInput: true,
    midTurnSteering: true,
    activeNotifications: true,
    stopSession: false,
    ultracode: false,
    contextWindow: false,
    externalProcesses: false,
    accountSwitching: false,
    modelFallbackNotices: false,
    autoPermissionMode: "always",
    toolPermissionRules: true,
    settingsApply: "next-turn",
    turnLiveness: "runtime",
    nativeFork: false,
    // Codex derives its own thread name.
    namedSessions: false,
    skipQuestions: false,
  },
}

// ── Copilot ─────────────────────────────────────────────────────────────────

function copilotSessionId(fileName: string): string | null {
  const match = new RegExp(`^(${SESSION_UUID})/events\\.jsonl$`, "i").exec(fileName)
  return match ? match[1] : null
}

const copilot: AgentDescriptor = {
  kind: "copilot",
  displayName: "GitHub Copilot CLI",
  modelTraining: null,
  binName: "copilot",
  dirName: base64DirNameCodec(COPILOT_DIR_PREFIX),
  projectWorktreeDir: null,
  sessionFile: {
    /** Copilot keeps one directory per session: `<uuid>/events.jsonl`. */
    name: (sessionId) => `${sessionId}/events.jsonl`,
    sessionId: copilotSessionId,
    // `<id>/events.jsonl` rebuilds from the id, so URLs stay short.
    urlId: (fileName) => copilotSessionId(fileName) ?? fileName.replace(/\.jsonl$/, ""),
    fileNameFromUrlId: (urlId) =>
      urlId.endsWith(".jsonl") ? urlId : `${urlId}/events.jsonl`,
    // Sub-agents are events inside the parent transcript, so every file is a root.
    transcriptRoot: (relativePath) => ownTranscriptRoot(copilotSessionId(relativePath)),
  },
  metadataFromHead: true,
  resume: {
    command: (sessionId, cwd) => cwd
      ? `copilot -C ${shellQuote(cwd)} --resume ${sessionId}`
      : `copilot --resume ${sessionId}`,
    args: (sessionId) => [`--resume=${sessionId}`],
  },
  // Cogpit launches Copilot as a stdio RPC server and configures each turn
  // afterwards, over `session.create` and `session.setPermissionMode`. These are
  // the flags its CLI accepts for the same settings when it is driven straight
  // from a shell instead.
  launchArgs: {
    permissions: (permissions) =>
      permissions?.mode === "bypassPermissions" || permissions?.mode === "auto"
        ? ["--allow-all"]
        : [],
    model: (model) => flag("--model", model),
    effort: (effort) => flag("--reasoning-effort", effort),
    fastTier: () => [],
  },
  serviceTier: null,
  cli: {
    packageName: "@github/copilot",
    homebrew: { name: "copilot-cli", cask: true },
    wingetId: "GitHub.Copilot",
    versionArgs: ["--version"],
    selfUpdate: {
      args: ["update"],
      // `/usr/local/bin/copilot` is also an npm prefix, so this is only ever
      // reached after the package-manager checks have declined — which they can
      // only do because the caller passes the realpath in as well.
      matches: (path) =>
        path.endsWith("/.local/bin/copilot") || path === "/usr/local/bin/copilot",
    },
    bundledBySdk: false,
    homeDirName: ".copilot",
    homeEnvVar: "COPILOT_HOME",
    installMarker: "session-state",
    homeIsDiscoverable: true,
    // `copilot` is too common a word to match loosely: editor extensions and
    // unrelated tools name it in their argv.
    process: {
      by: "executable",
      sessionIdFromCommand: (command) =>
        commandCapture(command, new RegExp(`--resume(?:=|\\s+)(${ARGV_SESSION_ID})`)),
    },
    install: {
      page: "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli",
      command: (platform) => platform === "win32"
        ? "winget install GitHub.Copilot"
        : "curl -fsSL https://gh.io/copilot-install | bash",
    },
    // No status command, and its own login may sit in the system credential
    // store, so only a token in the environment is proof either way.
    signIn: {
      args: ["login"],
      envVars: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
      statusArgs: null,
      readStatus: () => "unknown",
    },
    codeMode: null,
  },
  config: {
    rootDirName: ".copilot",
    // Copilot reads the same cross-CLI instruction file Codex does, so the two
    // entries merge into one row carrying both badges.
    instructions: [{ in: "scope", path: "AGENTS.md", scopes: ["global", "project"] }],
    settings: [{ in: "root", path: "config.json", scopes: ["global"] }],
    skillsDir: "skills",
    agentsDir: null,
    commandsDir: null,
    themesDir: null,
    pluginsDir: null,
  },
  contextWindow: {
    // Copilot brokers models from several vendors, so this is the smallest
    // window any of them offers rather than a per-model table Cogpit cannot
    // keep current.
    defaultLimit: 200_000,
    limits: [],
    compactBuffer: 0,
    extendedContext: null,
  },
  capabilities: {
    worktrees: false,
    mcp: false,
    connections: false,
    slashCommands: false,
    workflows: false,
    agentTeams: false,
    subagentTranscripts: false,
    nestedSubagents: false,
    sharing: false,
    goals: false,
    undo: true,
    // Copilot persists no undo state of its own, so there is nothing to redo
    // from and no branch history to show.
    redo: false,
    nativeRewind: true,
    fileCheckpoints: false,
    // Effort is only offered for models whose catalog entry advertises it.
    reasoningEffort: false,
    configurableContextWindow: false,
    fastTier: false,
    lowPriorityInTerminal: false,
    imageInput: false,
    midTurnSteering: true,
    activeNotifications: true,
    stopSession: true,
    ultracode: false,
    contextWindow: false,
    externalProcesses: true,
    accountSwitching: false,
    modelFallbackNotices: false,
    autoPermissionMode: "always",
    toolPermissionRules: true,
    settingsApply: "next-turn",
    turnLiveness: "runtime",
    nativeFork: true,
    namedSessions: true,
    skipQuestions: false,
  },
}

const acp: AgentDescriptor = {
  ...copilot, kind: "acp", displayName: "ACP agent", binName: "acp",
  dirName: base64DirNameCodec("acp__"),
  sessionFile: { name: (id) => `${id}.jsonl`, sessionId: sessionIdFromJsonlName, ...jsonlPathUrlCodec, transcriptRoot: (path) => { const segments = plainPathSegments(path); return segments?.length === 1 ? ownTranscriptRoot(sessionIdFromJsonlName(path)) : null } },
  resume: { command: () => "Resume this session in Cogpit", args: () => [] },
  launchArgs: { permissions: () => [], model: () => [], effort: () => [], fastTier: () => [] },
  cli: { ...copilot.cli, packageName: "", homebrew: null, wingetId: null, selfUpdate: null, requiresConfiguration: true, homeDirName: ".cogpit-acp", homeEnvVar: "COGPIT_ACP_HOME", homeIsDiscoverable: true, installMarker: "projects", install: null, signIn: null },
  config: { ...copilot.config, rootDirName: ".cogpit-acp", instructions: [], settings: [], skillsDir: null },
  capabilities: { ...copilot.capabilities, undo: false, redo: false, nativeRewind: false, nativeFork: false, midTurnSteering: false, activeNotifications: false, externalProcesses: false, autoPermissionMode: "never", toolPermissionRules: false, namedSessions: false },
}

/**
 * Where, inside the Antigravity CLI's home, Cogpit keeps its own transcript of
 * each session. The CLI's conversations are protobuf databases, so Cogpit
 * records what it drives instead of reading them back.
 */
export const ANTIGRAVITY_TRANSCRIPTS_DIR = "antigravity-cli/cogpit-sessions"

/**
 * Google's Antigravity CLI. Cogpit drives `agy acp` over the Agent Client
 * Protocol and names each transcript by the agent's conversation id, so
 * `agy --conversation` reopens it in a terminal.
 */
const antigravity: AgentDescriptor = {
  ...acp, kind: "antigravity", displayName: "Antigravity", binName: "agy",
  dirName: base64DirNameCodec("agy__"),
  resume: {
    command: (sessionId, cwd) => {
      // An account instance's sign-in lives in its own home, which a plain terminal does not use.
      if (splitInstanceSessionId(sessionId).instanceId !== "default") return "Resume this session in Cogpit"
      return cwd ? `cd ${shellQuote(cwd)} && agy --conversation ${sessionId}` : `agy --conversation ${sessionId}`
    },
    args: (sessionId) => ["--conversation", sessionId],
  },
  launchArgs: {
    permissions: (permissions) => {
      switch (permissions?.mode) {
        case "bypassPermissions": return ["--dangerously-skip-permissions"]
        case "acceptEdits": return ["--mode", "accept-edits"]
        case "plan": return ["--mode", "plan"]
        default: return []
      }
    },
    model: (model) => flag("--model", model),
    effort: (effort) => flag("--effort", effort),
    fastTier: () => [],
  },
  cli: {
    ...acp.cli,
    homebrew: { name: "antigravity-cli", cask: true },
    wingetId: "Google.AntigravityCLI",
    selfUpdate: { args: ["update"], matches: (path) => path.endsWith("/.local/bin/agy") || path.endsWith("/.local/bin/agy.exe") },
    requiresConfiguration: false,
    homeDirName: ".gemini",
    // The CLI only moves with HOME; this places an account instance's transcripts.
    homeEnvVar: "COGPIT_ANTIGRAVITY_HOME",
    installMarker: "antigravity-cli/conversations",
    // A Google sign-in goes to the OS keyring, one entry for every profile,
    // unless the CLI believes it runs over SSH; then it uses a file in its home.
    instanceEnv: { SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0" },
    process: { by: "executable", sessionIdFromCommand: (command) => commandCapture(command, new RegExp(`(?:--conversation|--resume|-r)(?:=|\\s+)(${ARGV_SESSION_ID})`)) },
    install: {
      page: "https://antigravity.google/docs/cli/install",
      command: (platform) => platform === "win32"
        ? "irm https://antigravity.google/cli/install.ps1 | iex"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    },
    // `agy acp --login` prints a Google sign-in link and reads the code back.
    // There is no offline status command: only a session start proves a sign-in.
    signIn: { args: ["acp", "--login"], envVars: [], statusArgs: null, readStatus: () => "unknown" },
  },
  config: {
    ...acp.config,
    rootDirName: ".gemini",
    instructions: [
      { in: "root", path: "GEMINI.md", scopes: ["global"] },
      { in: "root", path: "AGENTS.md", scopes: ["global"] },
      { in: "scope", path: "GEMINI.md", scopes: ["project"] },
      { in: "scope", path: "AGENTS.md", scopes: ["project"] },
    ],
    skillsDir: "config/skills",
  },
  contextWindow: { defaultLimit: 1_000_000, limits: [], compactBuffer: 0, extendedContext: null },
  // Thinking levels come from the live catalog, for the model the agent reported them for.
  capabilities: { ...acp.capabilities, imageInput: true, reasoningEffort: true },
}

// ── Registry ────────────────────────────────────────────────────────────────

const DESCRIPTORS: Readonly<Record<AgentKind, AgentDescriptor>> = Object.freeze({
  claude,
  codex,
  copilot,
  acp,
  antigravity,
})

export function descriptorFor(kind: AgentKind): AgentDescriptor {
  return DESCRIPTORS[kind]
}

/** The command that continues a Code Mode session in a terminal; null for an agent without Code Mode. */
export function codeModeResumeCommand(kind: AgentKind, sessionId: string): string | null {
  const { cli, resume } = descriptorFor(kind)
  if (!cli.codeMode) return null
  return [...Object.entries(cli.codeMode.env).map(([key, value]) => `${key}=${value}`), resume.command(sessionId)].join(" ")
}

export function allDescriptors(): readonly AgentDescriptor[] {
  return AGENT_KINDS.map((kind) => DESCRIPTORS[kind])
}

/** An agent a person installs and signs in to themselves. */
export interface InstallableAgentDescriptor extends AgentDescriptor {
  readonly cli: AgentCli & { readonly install: AgentInstallGuide; readonly signIn: AgentSignIn }
}

function isInstallable(descriptor: AgentDescriptor): descriptor is InstallableAgentDescriptor {
  return descriptor.cli.install !== null && descriptor.cli.signIn !== null
}

/**
 * Installable agents in the order setup offers them. The agent owning every
 * unprefixed project leads, because it is the one Cogpit prefers whenever
 * several are equally present.
 */
export function installableDescriptors(): readonly InstallableAgentDescriptor[] {
  const preferred = descriptorForDirName(null)
  return [preferred, ...allDescriptors().filter((descriptor) => descriptor !== preferred)]
    .filter(isInstallable)
}

/**
 * The one agent with a given property, for code that only makes sense while
 * exactly one has it — the configured home, the slash-command palette. Fails
 * loudly on zero or several rather than silently picking the first, so a
 * capability a second agent gains is noticed instead of misrouted.
 */
export function soleDescriptorWhere(
  predicate: (descriptor: AgentDescriptor) => boolean,
  what: string,
): AgentDescriptor {
  const matches = allDescriptors().filter(predicate)
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one agent with ${what}, found ${matches.length}`)
  }
  return matches[0]
}

/**
 * Resolve the agent that owns a project dirName.
 *
 * This is Cogpit's **source of truth** for "which agent is this session?". It
 * beats content sniffing because it is known before a single byte is read, it
 * is what the URL carries, and it is what every write path (spawn, undo,
 * branch) already keys on. `ParsedSession.agentKind` is the parser's own
 * finding and is used to cross-check, never to override.
 *
 * Falls back to Claude for a null/unknown dirName, matching the historical
 * behaviour every caller depends on.
 */
export function descriptorForDirName(dirName: string | null | undefined): AgentDescriptor {
  const scoped = splitInstanceDirName(dirName)
  if (scoped.instanceId !== "default") {
    const descriptor = descriptorForDirName(scoped.nativeDirName)
    return {
      ...descriptor,
      dirName: { ...descriptor.dirName, encode: (cwd) => instanceDirName(scoped.instanceId, descriptor.dirName.encode(cwd)), decode: (name) => descriptor.dirName.decode(splitInstanceDirName(name).nativeDirName) },
      sessionFile: { ...descriptor.sessionFile, name: (id) => descriptor.sessionFile.name(splitInstanceSessionId(id).nativeId), sessionId: (file) => { const nativeId = descriptor.sessionFile.sessionId(file); return nativeId ? instanceSessionId(scoped.instanceId, nativeId) : null }, transcriptRoot: (file) => { const root = descriptor.sessionFile.transcriptRoot(file); return root ? { ...root, rootSessionId: instanceSessionId(scoped.instanceId, root.rootSessionId) } : null } },
    }
  }
  for (const kind of AGENT_KINDS) {
    if (kind === "claude") continue
    if (DESCRIPTORS[kind].dirName.owns(dirName)) return DESCRIPTORS[kind]
  }
  return claude
}

/** Convenience wrapper: the agent kind owning a project dirName. */
export function agentKindForDirName(dirName: string | null | undefined): AgentKind {
  return descriptorForDirName(dirName).kind
}

/**
 * Encode a project path for a given agent. An agent whose encoding is lossy
 * cannot recover its canonical dirName from the path, so a caller that already
 * holds it passes it as `knownDirName` rather than let it be re-derived.
 */
export function projectDirNameFor(
  kind: AgentKind,
  cwd: string,
  knownDirName?: string,
): string {
  const codec = DESCRIPTORS[kind].dirName
  if (knownDirName && codec.lossy) return knownDirName
  return codec.encode(cwd)
}

/** True when `fileName` looks like a session transcript for `kind`. */
export function sessionIdFromFileName(kind: AgentKind, fileName: string): string | null {
  return DESCRIPTORS[kind].sessionFile.sessionId(fileName)
}

/** True when `value` is a bare session UUID. */
export function isSessionUuid(value: string): boolean {
  return SESSION_UUID_RE.test(value)
}

/** Canonical access identity, preserving the instance token's case. */
export function canonicalSessionId(value: string): string | null {
  try {
    const { instanceId, nativeId } = splitInstanceSessionId(value)
    return isSessionUuid(nativeId) ? instanceSessionId(instanceId, nativeId.toLowerCase()) : null
  } catch {
    return null
  }
}

export const PERSISTED_AGENT_HOME_FIELD = "claudeDir"
