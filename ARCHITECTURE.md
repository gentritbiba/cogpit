# Cogpit architecture — the agent layer

Cogpit drives four agent CLIs: Claude Code, Codex, GitHub Copilot CLI and
Google Antigravity CLI, plus any agent that speaks the Agent Client Protocol
(ACP). This document describes how the product stays one product instead of
several, and how another CLI is added.

The broader dependency rules — runtime layers, package boundaries, release
gates — live in [`docs/architecture/README.md`](docs/architecture/README.md).

## The rule

> New agent-specific knowledge belongs in the agent layer.

Callers should ask the layer a question such as "what can this session do?",
"where does its transcript live?" or "send this message". Existing references
outside the layer are tracked as migration debt. `bun run check:agents` prevents
that vocabulary from growing and requires its budget to shrink as references
are removed. See [Enforcement](#enforcement).

## Vocabulary

The word *provider* is overloaded in this repo (`providerUpdates`, React context
providers). The agent layer uses **agent**:

| Term | What it is | Where it lives |
| --- | --- | --- |
| `AgentKind` | `"claude" \| "codex" \| "copilot" \| "acp" \| "antigravity"` | `shared/session/types.ts` |
| `AgentDescriptor` | Frozen data: dirName codecs, file naming, resume argv, launch flags, CLI install facts, config layout, context window, capabilities | `shared/session/agent-descriptors.ts` |
| `AgentFormat` | Pure transcript grammar: detect, parse, append, status, metadata, turn boundaries | `shared/session/agents.ts` + one module per agent |
| `AgentStore` | On-disk session storage (`node:fs`) | `server/agents/*Store.ts` |
| `AgentRuntime` | The live CLI process or RPC connection | `server/agents/*Runtime.ts` |

The descriptor is the table; the other three are the behaviours. A capability is
always named as a capability — `capabilities.worktrees`, never `kind === "claude"`.

## Layer rules

1. `shared/` contains **zero** `node:` imports. The renderer bundles it, so
   anything touching the filesystem is an `AgentStore` and belongs in `server/`.
2. `server/` never imports `src/`. `packages/` may only import `packages/`.
3. `scripts/sync-cogpit-memory.ts` **byte-copies** its listed
   `shared/session/` modules into
   `packages/cogpit-memory/src/lib/`. Editing the copy is a CI failure; run
   `bun run sync-cogpit-memory` after touching the originals. That package cannot
   import `server/`, so it keeps its own thin `node:fs` walker
   (`packages/cogpit-memory/src/lib/stores.ts`) — the *walking* is duplicated,
   the *knowledge* is not.
4. `scripts/check-architecture.ts` counts `import type` as a real graph edge and
   runs Tarjan. The import graph must stay acyclic.

## Cycle-safe topology inside `shared/session/`

```text
types.ts                                    ← leaf: AgentKind, AGENT_KINDS, SessionStatus
  ↑
turnBuilder · sessionStats · turnContent · messageTypeGuards
codex-patches · codex-tool-normalization · codex-exec · agentEnvelope
agent-descriptors.ts                        ← imports only ./types
  ↑
claude.ts · codex.ts · copilot.ts           ← AgentFormat impls; MUST NOT import agents.ts
  ↑
agents.ts                                   ← the registry (imports the three impls)
  ↑
parser.ts · sessionStatus.ts · interactiveState.ts · edit-calls.ts · toolSummary.ts
```

Two properties keep this a DAG:

- **`AGENT_KINDS` lives in the leaf**, so an implementation can read the
  detection order without importing the registry that dispatches on it.
- **`agent-descriptors.ts` is parser-free.** It imports `./types` and nothing
  else, so a caller that only needs a dirName codec does not drag 40 KB of
  transcript parsers along with it.

Detection order is explicit rather than accidental: `AGENT_KINDS` is
`["acp", "codex", "copilot", "antigravity", "claude"]`. The others carry
positive discriminators; Claude is the terminal arm and its `detectsText` returns `true`
unconditionally. The *order* is the contract, so no implementation has to know
about its siblings.

## Registries

Each concern has one registry. Each is a frozen `Record<AgentKind, T>` read
through functions, with no service locator or DI container. `server/agents/index.ts`
also exposes a `createStoreRegistry(table)` factory so a test can substitute a fake
instead of mocking module paths.

| Registry | Resolvers |
| --- | --- |
| `shared/session/agents.ts` | `formatFor(kind)`, `formatForText(jsonl)`, `formatForRecords(records)` |
| `shared/session/agent-descriptors.ts` | `descriptorFor(kind)`, `descriptorForDirName(dirName)`, `allDescriptors()` |
| `server/agents/index.ts` | `storeFor(kind)`, `storeForPath(filePath)`, `storeForDirName(dirName)` |
| `server/agents/runtimes.ts` | `runtimeFor(kind)`, `runtimeForDirName()`, `runtimeForSession()`, `resolveSessionAgent()` |
| `src/lib/agents/` | re-exports the shared registry, plus the presentation (icons are React and cannot live in `shared/`) |

Runtimes are deliberately kept out of `server/agents/index.ts`: the stores there
are leaves, while the runtimes reach back into `../sessionPaths` and
`./codexExecution`, which read the store registry. Routes import stores from
`./index` and runtimes from `./runtimes`.

### Which agent is this session?

`dirName` **wins** over content sniffing. It is known before a byte is read, it
is what the URL carries, and it is what every write path (spawn, undo, branch)
already keys on. `ParsedSession.agentKind` is the parser's own finding: it
cross-checks, it never overrides. `parseSessionAppend` dispatches on raw-record
shape rather than `agentKind`, because `agentKind` is optional on
`ParsedSession` and a lookup would throw on the append hot path.

### Executable resolution for Claude

Claude Code is the only agent whose binary can come from multiple sources: a user-installed CLI on `PATH`, an npm shim that wraps a native binary, or the copy vendored by Cogpit's Agent SDK dependency. Codex and Copilot run whatever `PATH` offers, so they have no choice to make.

Cogpit stores the user's executable preference in `AppConfig.agentExecutable` (one of `"auto"` / `"path"` / `"npm"` / `"bundled"` / `"custom"`, with optional custom path). When spawning Claude sessions, `server/agents/claudeExecutable.ts` resolves that choice:

- `"auto"` — prefer the installed CLI if it is at least as new as the bundled copy; otherwise fall back to bundled
- `"path"` — use the installed CLI, or undefined if not found
- `"npm"` — follow the npm shim to the native binary it wraps, or undefined if not found
- `"bundled"` — use the SDK's vendored copy, or undefined if the platform package is not present
- `"custom"` — use a user-supplied path, or undefined if it is empty

The descriptor's `AgentCli.bundledBySdk` boolean (set to `true` only for Claude) indicates whether the SDK vendors a copy, which is what enables the executable picker. The live binary path is queried via `GET /api/agent-executable/:kind`, which is read-only, so an edition's route policy may treat it as authed-only.

A lookup that finds no binary is not remembered, so a CLI installed while Cogpit runs is used by the next session. Before spawning, the Claude runtime checks that the resolved binary exists and otherwise fails with `AGENT_NOT_INSTALLED`, never the SDK's own "reinstall the SDK" error. `/api/provider-updates` reports the bundled copy with `installMethod: "bundled"` and no registry lookup, because it updates with Cogpit.

### Missing or signed-out agents

`AgentCli.install` (official page, per-platform command) and `AgentCli.signIn` (argv for the CLI's own login) are the facts; `shared/session/agentFailures.ts` turns any agent's failure text and HTTP status into `not_installed`, `not_signed_in`, `http_status` or `other`, with the plain wording the UI shows. Each format maps its own failure records onto that: Claude's synthetic `isApiErrorMessage` reply, Codex's failed `task_complete`, Copilot's `session.error`. The derived status then ends the turn with `failure`, so `cogpit-session` reports outcome `error` and the conversation shows a sign-in card. Its Sign in button (and `/login` in the composer) names only the agent and the session's provider-account instance; the terminal panel, which registers itself as the runner (`src/lib/agents/signIn.ts`), sends that as a PTY `spawn` with `signIn: { agent, instanceId }`, and the server builds the launch in `server/agents/signIn.ts`: the binary Cogpit spawns (the bundled copy included) or the instance's own executable, `signIn.args`, the instance's home and config folders from the worker's environment builder, and `resolveAgentCommand` so a Windows npm shim runs through `cmd.exe`. Without a terminal the card shows the same launch as a command to copy: `signInCommand` from `/api/provider-updates` for the default account, the instance's `setupCommand` from `/api/provider-instances` for an administrator. `/api/agent-check` takes its sign-in command from the same builder (`agentSignInTerminalCommand`), so setup, Settings → Agents and the "Check agent setup" dialog show what the terminal runs, and their Sign in button starts that terminal sign-in where a terminal panel exists. The renderer's view of `/api/provider-updates` (`src/lib/agents/availability.ts`) is keyed by device scope, so another machine's answer is never shown. `server/agents/failureLog.ts` writes one line per failed start or turn with the classified reason.

`AgentCli.codeMode` describes an experimental mode a CLI turns on for a driven session only when its environment arrives in the launch's own settings (Claude Code's Code Mode: `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` in the `env` block of the Agent SDK's `settings` option, 2.1.33x+; the process environment is ignored for SDK and `claude -p` runs). With the `codeMode` setting on, `server/agents/codeModeSettings.ts` adds that block to every Claude launch (new, resumed, and the control queries that resume a session for undo), so Code Mode sessions are ordinary chat sessions. A provider-account worker reads the setting from the machine's config (`COGPIT_WORKER_MACHINE_CONFIG_PATH`), not its account's. The PTY socket refuses the terminal Code Mode spawn older Cogpits sent. Resuming a Code Mode session with the setting off is refused by the CLI; `server/agents/startupFailures.ts` turns that refusal into a message that names the setting when the CLI's `code_mode_refusal` says only the request was missing, and keeps the CLI's own reason otherwise. Inside a provider-account worker it offers no terminal command, since that account's home and binary aren't what a pasted command would use.

## Enforcement

`bun run check:agents` (wired into `.github/workflows/quality.yml`) splits the
repo in two. It counts lines that name Claude, Codex or Copilot. It does not
attempt to interpret whether a line contains a branch:

- **The owned zone** may name an agent freely — that is its job:
  `server/agents/**`, `src/lib/agents/**`, the `shared/session/` agent modules
  and their generated cogpit-memory copies, plus the two endpoints that exist
  only to expose one CLI's own protocol.
- **Everywhere else** carries a per-file budget in
  `scripts/agent-vocabulary.json`, or in an edition package's own
  `agent-vocabulary.json` for its files. Exceeding it fails. Coming in *under* it also
  fails, naming the new number — that ratchet is what stops the vocabulary
  leaking back once a domain is clean. Delete the entry when a file reaches zero.

Detection is a case-insensitive substring, deliberately: a word-boundary regex
misses `codexAppServer`, `isCodexDirName` and `CopilotRuntime`, i.e. most real
call sites. Comments count too — prose naming a CLI is how the knowledge leaks
back in.

Re-seed after a cleanup with `bun scripts/check-agents.ts --write`.

## ACP agents

`server/agents/acpRuntime.ts` drives any agent that speaks the Agent Client
Protocol. `createAcpRuntime(profile)` owns the process, sessions, approvals,
questions and the transcript; an `AcpProfile` supplies what differs: how to
launch the agent, which config options a turn sets, which permission requests
Cogpit answers itself, how tool calls map onto the timeline's tool cards, and
which errors mean "sign in". Cogpit writes the transcript itself in Claude's
grammar, under a header record naming the agent (`acpFormat` in
`shared/session/agents.ts`), so parsing, status and summaries reuse Claude's.

The generic `acp` kind runs whatever executable a provider instance names.
`antigravity` (`server/agents/antigravityRuntime.ts`) runs `agy acp`: its
session ids are the agent's own conversation ids, so `agy --conversation`
resumes them, and its transcripts live in `ANTIGRAVITY_TRANSCRIPTS_DIR` under
`~/.gemini`. A new ACP-speaking CLI is a descriptor plus a profile.

## How to add a fourth agent CLI

Every step below is additive. If you find yourself editing a file outside the
owned zone, that file is the bug, not the plan.

1. **`shared/session/types.ts`** — add the kind to `AgentKind` and to
   `AGENT_KINDS`, before `"claude"` (it must stay the terminal arm).
2. **`shared/session/agent-descriptors.ts`** — add one `AgentDescriptor`: how it
   names project directories and session files, its resume command and argv, its
   `launchArgs`, where its CLI and config live, its context window, and one value
   for every capability flag. Adding the entry is what makes the compiler point
   at anything still missing.
3. **`shared/session/<agent>.ts`** — implement `AgentFormat` and register it in
   `agents.ts`. It must not import `agents.ts` back.
4. **`scripts/sync-cogpit-memory.ts`** — add the new module to `FILES` (the list
   stays explicit: auto-discovery would sweep tests into the published package),
   then run `bun run sync-cogpit-memory`.
5. **`server/agents/<agent>Store.ts`** — implement `AgentStore` over the CLI's
   sessions root, using the shared containment primitive in `./containment`,
   with the head-read identity and full metadata readers as a sibling
   `<agent>Metadata.ts`. Listings come from a session catalog
   (`server/sessionCatalog/storeCatalog.ts`) the store creates from a
   `StoreCatalogSource`: its `listDir` describes one directory of the tree, and
   the catalog watches those directories, re-reading only what changed;
   `listSessionFiles` stays a fresh walk over the same `listDir`. An agent that
   records the project only inside the transcript gets its project files from
   `./transcriptProjects`.
   `agentsWroteSince` is polled while a session is watched, so it answers false
   when the CLI's agent transcripts cannot be found cheaply.
   Register it in `server/agents/index.ts`.
6. **`server/agents/<agent>Runtime.ts`** — implement `AgentRuntime` over whatever
   transport the CLI speaks, with the transport itself as a sibling module in the
   same directory, and the live model catalog in `<agent>Models.ts`.
   `activity().agentsRunning` comes from the process itself, never from
   transcript timing: `sessionAgentsRunning` in `./agentsRunning` already falls
   back to the store for sessions no runtime holds. `listActive()` is read every
   2 s while a client follows the session list (`server/sessionList/`), so it
   stays an in-memory answer.
   Register it in `server/agents/runtimes.ts`.
7. **Per-record tables in `server/agents/`** — add a row to `tailRecords.ts`
   (status from the tail), `summaryFolds.ts` (Mission Control cards),
   `usageScanners.ts` (cost accounting) and `recordReaders.ts` (effort and
   prompt text). Each is a total `Record<AgentKind, …>`, so a missing row is a
   type error.
8. **`src/lib/agents/presentation.ts`** — icon, labels, permission-mode copy,
   chart colour, display order. Agent-specific wire readers live beside it
   (`quota.ts`, `goals.ts`, `nativeRewind.ts`, `modelFallback.ts`).
9. **Containment and gates** — add the CLI name and owned module patterns to
   `scripts/check-agents.ts`, update the vocabulary budget, then run `bun run typecheck && bun run test && bun run check:architecture
   && bun run check:cogpit-memory-sync && bun run lint && bun run
   check:duplicates && bun run check:agents`.

New code should not add a fourth name-based arm to routes, hooks, components,
the session list, undo, notifications, cost accounting or the config browser.
Prefer a capability or descriptor field. Some of these areas still contain
budgeted references from before the agent layer; migrate those references when
they block the new CLI.

## Theme ownership

`packages/plugin-ui/theme.css` is the shared color contract for the app and plugins. `.theme-layered` defines the translucent surface system; `.dark` switches it from white canvas/black layers to black canvas/white layers. Change `--surface-opacity` there to adjust every layer.

- Page and sidebar shells use `bg-canvas` / `bg-sidebar`. Layout wrappers stay transparent.
- Cards, editors, tool results and controls use semantic backgrounds (`bg-card`, `bg-background`, `bg-muted`). Nested surfaces compound naturally. Components never check the selected theme.
- Floating menus, sticky overlays and dialogs use `bg-popover`, an opaque color derived from the canvas and surface opacity so underlying text cannot bleed through.
- `src/lib/themes.ts` owns theme choices and root classes; `shared/contracts/appearance.ts` the ids. Each machine keeps its own theme in `appearance.local.json` in its data root (`GET`/`PUT /api/appearance`, also in `/api/hello` so a hub knows it before opening the machine). `src/lib/deviceThemes.ts` remembers what each machine wears in this browser, and `build/themeBootstrap.ts` emits a small blocking script for web and Electron that applies the active machine's theme before the app renders.
- `.theme-scope` gives an element's subtree its own theme, whatever `<html>` wears: DeviceRoot puts each machine's pane in its machine's theme, so two machines side by side during a swipe each look like themselves. `<html>` (and so everything portaled to `<body>`) wears the active machine's theme. The `dark:` variant and `.color-scheme-inverse` answer to the nearest scope.
- `src/plugins/runtimeContext.ts` derives the public color-token names from the stylesheet. The sandbox shell applies tokens, mode, locale and motion preferences before plugin code runs and updates them on host events. Plugins use `@cogpit/plugin-ui` without their own theme effects.
- The shared `HighlightedEditor` serves project files and configuration files. Shiki follows the root mode. `readTerminalTheme` adapts the same tokens to xterm; its canvas and viewport remain transparent, and theme changes preserve the terminal instance and output.

Provider status colors, syntax highlighting and external webpage/media content retain their own meaning. New application surfaces use the shared tokens instead of literal neutral colors or per-theme overrides.

## Editions

Cogpit can include an optional edition package from `editions/team/`, a git submodule that a
public clone leaves empty. Anything that asks whether the package is present looks for
`editions/team/index.ts`. Without it Cogpit builds, tests and runs as the complete personal
app. The server reaches an edition only through `server/edition/` (the `EditionModule` hooks,
whose defaults are personal), and the renderer only through `src/edition/` (typed UI slots
that default to nothing, loaded lazily when a server reports another edition).
`bun run check:architecture` keeps every other file from naming the package. Edition packages
document themselves.

Connections (`server/connections/`) give an agent the accounts its person signed in to on other
services, as MCP servers on Cogpit's own gateway, as it starts or resumes (`connectionsForAgent`),
and may keep the host's MCP servers and account connectors from it. Core keeps the store, the
vault and the routes (`/api/connections`) for every edition and asks the running edition's
`connectionsDirectory` who is who; without one, personal Cogpit's owner holds every login, and a
sign-in comes back to the address the browser reached the server at unless `COGPIT_PUBLIC_URL` is
set. A store that cannot be read stops boot only where the directory's `storage.required` says so;
personal Cogpit starts with connections closed instead. Agents whose descriptor has the `connections` capability take them:
`server/agents/launchConnections.ts` for SDK sessions, `codexSessionConfig.ts` for app-server
threads, which are reloaded once their connections change. The UI is core's too (`src/components/connections/`:
the Connections main view, the home card, the composer's chip); `manage` on `/api/connections`
says who sees Manage, and an edition adds who may use a connection through the
`connectionSharing` UI slot. `server/agents/hostPrompts.ts`
raises a prompt on a session from the server itself; it travels and is answered like an agent's
elicitation, and may name who alone can answer it.

## Durable conversations and provider instances

The Cogpit-owned conversation, command, question and task store is described in
[docs/orchestration.md](docs/orchestration.md). Routes, the session CLI and stateless
session MCP tools use the same dispatcher and SessionHost authorization. Native
transcripts stay in the agent stores; account instances qualify their identities
and execute their runtimes in separate workers.

## Weak connections

A browser may reach its machine over a tunnel or a phone's signal, so:

- `server/compression.ts` gzips JSON, text and event streams. Each event is flushed as it
  is written. The hub proxy forwards the browser's `Accept-Encoding` and pipes the
  device's compressed bytes through, except between a browser on the hub's own machine
  and a device it reaches directly.
- `server/hub/directLink.ts` finds the direct route to a tunnelled device on the same
  network, over the TLS that `server/directAccess.ts` adds to the server's port. A device
  running on Bun offers none and keeps its registered address.
- A stream that replays a file waits for a slow reader with `drained`
  (`server/lib/drained.ts`).
- Every event stream writes `STREAM_HEARTBEAT_FRAME` on connect and every
  `STREAM_HEARTBEAT_MS` (`shared/contracts/streamHeartbeat.ts`). A client follows its
  `EventSource` with `StreamHeartbeat` (`src/lib/streamHeartbeat.ts`) and reconnects when
  the beats stop, which is how it notices a connection that died without an error.
- `deliverCommand` (`src/lib/commandDelivery.ts`) keeps a command until the connection is
  back, under one durable command id, for up to `DELIVERY_PATIENCE_MS`. Before it
  repeats one, it reads from a remote machine's `/api/hello` that repeats are taken once
  (`sessionApi` 2 for messages, `answerReceipts` for answers). `sendInOrder` keeps a
  session's messages in the order they were written; an answer to a question does not wait
  for them. Both are pinned to the machine and account they started on: the hub and the
  command routes refuse them for another account (`server/lib/expectedAccount.ts`).
  `DeviceRoot` remounts a recovered machine's app only after `deliveriesSettled`.

## Screen control

A person or an agent can see a computer's screen and drive its mouse and keyboard
(design in `docs/screen.md`). The layers, top to bottom:

- **Renderer**: the Screen panel speaks `/__screen` (a device pane `/hub/<id>/__screen`)
  and `/api/screen/*`; the banner on the shared machine reads the local
  `GET /api/screen/events`.
- **Agents**: `cogpit-session screen …` (`server/sessionCli/screen.ts`) calls
  `server/screen/` directly, or with `--device` the device's own `/api/screen/*`
  through `server/hub/deviceRequest.ts`, naming the session in `SCREEN_ACTOR_HEADER`.
- **TS server** (`server/screen/`, `server/routes/screen.ts`): the sharing mode
  (`off | view | control`) in its own owner-only `<dataDir>/screen.json`, changed only by a
  direct request (never through a hub, which marks what it forwards with
  `HUB_FORWARDED_HEADER`); access (`mayActHostWide`); mode enforcement, which the core does
  not know; presence and agent activity, pushed as `ScreenHostState` on the SSE stream, on
  every `/__screen` socket and to the Electron main process (`ScreenStateMessage`, answered
  with `ScreenStopMessage`). A core answer or stream error `SCREEN_STOPPED` (the person
  ended the capture from the OS) is handled like Stop; when sharing goes off every open
  `/__screen` socket gets the reason (`SCREEN_STOPPED` or `SCREEN_DISABLED`), then the off
  state, then the close. A step down or off that cannot be saved is logged and named in
  the status `reason`, since a restart could bring the earlier mode back. The stream is `relayToCore`; the
  HTTP routes read the core's answers whole, except `permissions`, which is forwarded.
- **cogpit-core** (`crates/core-screen`, `/v1/screen`): capture, scaling, JPEG, input and
  backends per platform; coordinates are normalized to a display.

`shared/screen/types.ts` is the contract between all of them. `/api/hello` advertises
`screenApi: 1`.
