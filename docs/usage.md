# Using Cogpit

[Install Cogpit](../README.md#get-started), then select a project and a session. Cogpit reads existing CLI history and connects to the agent runtime when you start or continue work. New to coding agents? [Your first session](first-session.md) walks through it step by step.

## Mission Control

Mission Control is the first screen: start a task in any project folder, answer what your sessions are waiting on, and find your sessions. Until a new install has its first session, it leads with a **Get started** checklist that ticks itself as an agent is ready, a folder is chosen and a task is sent; dismiss it at any time. The box holds the choices for the next session: its folder, its access and its model. **Choose a folder** goes straight to the folder browser; once there is a folder, its name opens your projects, with the folder browser at their foot. A server can name the folder people start in, so they can type straight away. Type a path there, `~/code/app` included, or browse to it. Cogpit warns before you choose your whole home folder or the top of a disk, because the agent can then reach everything in it. Choosing the folder only selects it; the first message starts the session. Press `Cmd+Enter` or `Ctrl+Enter` to choose the folder shown.

## Workspace

On desktop, **Browser** opens directly from the header. The three-dot **Tools** menu includes **Project files** and, when the session has changes, **File changes**. **Project files → From agents** opens the Library. Select the Crew icon to inspect linked sessions. Its dot is amber for blocked members, green for running work or blue for unread results. On mobile, use the Workspace tab.

**Needs you** counts requests you can answer, oldest first. Completed work and session notes are separate. **All projects** uses the same history, search and archive controls as the sidebar. **New session** opens Home with the project selected. Press Escape before sending to return.

## Agent support

Start sessions with Claude Code, OpenAI Codex, GitHub Copilot CLI, or Google Antigravity CLI. Model options come from the installed CLIs. Cogpit shows reasoning effort, image input, and speed controls when the selected provider and model support them.

| Control | Claude Code | OpenAI Codex | GitHub Copilot CLI | Antigravity CLI |
| --- | --- | --- | --- | --- |
| Start and resume sessions | Yes | Yes | Yes | Sessions started in Cogpit |
| Model selection | Yes | Yes | Yes | Yes, with thinking level |
| Approvals and questions | Yes | Yes | Yes | Yes |
| Branch and rewind | Cogpit history controls | Cogpit history controls | Native fork and rewind | No |
| Redo | Yes | Yes | No | No |
| Goals | Native goal lifecycle | Goals with optional token budgets | No | No |
| Guest session sharing | Yes | No | No | No |
| MCP server selector | Yes | No | No | No |

Codex uses a persistent app-server connection for native threads, turns, steering, interruption, goals, and approvals. Older installations can use a legacy CLI fallback. If a requested Codex model is unavailable, Cogpit reports the fallback and retries with the provider default.

Antigravity runs Google's `agy` CLI (1.5 or newer) as an Agent Client Protocol server, `agy acp`. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (on Windows, `irm https://antigravity.google/cli/install.ps1 | iex`), then sign in once with `agy acp --login`: it prints a Google link and asks for the code that page shows. Cogpit keeps its own transcript of each Antigravity session in `~/.gemini/antigravity-cli/cogpit-sessions`, named by the agent's conversation id, so `agy --conversation <id>` opens the same conversation in a terminal. Conversations started in the `agy` terminal app are not listed. The access chip maps onto the agent's modes: **Ask**, **Plan** and **Accept Edits** select the agent's own mode, and **Full access** keeps its default mode while Cogpit allows each request. A multiple-choice question the agent asks always reaches you, whatever the access level. Models, and each model's thinking levels, come from your Google account before any session starts: Cogpit reads them from one empty Antigravity conversation of its own, which it reuses.

Copilot discovery reads events from `~/.copilot/session-state`. It does not import VS Code Copilot Chat history. Copilot timelines include recorded nested agent activity, file changes, pull request links, and available usage data. Cogpit does not expose Copilot goals, workflows, or MCP editing. You can browse its instructions, settings, and skills in the configuration editor.

## Sessions and conversation history

The desktop header keeps Home, the session menu and workspace tools on one line above the conversation. Use the sidebar button beside Home to hide or show session history.

The sidebar and mobile Sessions tab list sessions newest first. Each row shows the title and age. Hover for a preview, or expand **Crew** to see the sessions it started. Pick a project at the top to hide repeated project names and see how many requests are waiting elsewhere.

**New** starts a session in the focused project or the current project. The arrow beside it lists recent projects and lets you browse folders. **Load older sessions** fetches more history.

Search by project, prompt, title, branch or pull request. Enter `#157`, a project name plus `#157`, or a GitHub pull request URL to find sessions that created or worked on that PR.

Archive a finished session to keep the sidebar short: hover a row and use the archive button, or right-click it. Focus the sidebar on a project and right-click its name at the top to archive every idle session in that project at once. Archiving only hides the session from the list; the transcript is untouched, and the toast offers Undo. **Show archived** in **Session list options** lists archived sessions again, dimmed with an archive mark, and a search always looks through them. Archived sessions come back on their own when they get new activity, including a message sent from Cogpit. Sessions with no activity for two weeks are archived automatically; restoring one keeps it listed until you archive it again. The archive is stored on the server, so every device sees the same list.

The timeline contains messages, expandable thinking blocks, tool calls, diffs, and compaction markers. Images and videos that an agent references with markdown image syntax render inline: images open in a zoomable viewer, and `mp4`, `m4v`, `webm` and `mov` files play with controls. Local files are served by the Cogpit server, so they show up on remote devices too. Expand a command to inspect its output. Adjacent shell calls share a card, and failures stay attached to the command that produced them.

Work stays expanded while a turn is live. Completed turns fold behind a duration row. Coding turns show changed files, recognized checks and pull requests. A missing or incomplete result is unverified. Expand a diff and choose a turn to return to its source. Cogpit virtualizes long transcripts so you can scroll through large sessions.

Claude token streaming is on by default. Set `COGPIT_STREAM_PARTIAL=0`, `false`, `off`, or `no` before launching Cogpit to disable partial messages while keeping completed session updates.

## Messages, models, and permissions

The model chip beside Send opens the provider, model, reasoning effort, and available speed controls. It offers the agents that are installed and signed in, and **Set up another** shows the rest. You can switch provider until a session's first message, and what you typed stays; a running session keeps its own, so its chip shows models only. If an agent turns out to be signed out, **Continue with** another one sends it your message instead. You can change several settings before clicking outside to close it. Image drag-and-drop and paste appear for models that accept images. Slash command suggestions include supported built-in commands and project skills and commands. Claude sessions offer `/output-style` to list output styles or switch to one.

On capable Claude models, Ultracode turns on standing multi-agent orchestration for the current session, at whichever effort you pick. It is off until you enable it and does not carry into another session.

The access chip beside the model chip, on Mission Control too, sets what the agent may do without asking. A new install starts in each agent's ask-first mode: **Ask** for Claude Code and Copilot, **Workspace** for Codex. Installs from before this change keep **Full access**, which lets the agent act without asking; it is shown in amber, and Cogpit explains it the first time you choose it. Choose a more restrictive profile to require approvals or limit operations. With **Full access**, Claude Code still stops Bash commands it cannot check for a dangerous `rm`. Cogpit allows the ones that remove nothing and sends the others back to the agent to rewrite with a clear target; it asks you only when the target is `/`, your home or the working folder, or when the agent repeats the command unchanged. Native approval requests show the command or operation and the decisions the runtime accepts. Codex requests from nested subagents also appear in the composer.

For Claude sessions, the MCP selector lets you filter available servers and enable or disable them for the session. Other CLIs use their own configuration.

## Goals and subagents

Set a persistent goal above the composer to track progress, token usage, elapsed time, and available evaluator feedback. Codex goals can use token budgets and pause or resume controls. Claude goals follow Claude Code's native lifecycle.

The session details panel shows recorded subagent status, task, duration, and tool count when the provider exposes them. Agent activity also stays attached to the parent conversation. Available transcript inspection differs by CLI.

## File changes, branching, and rewind

The file changes panel offers a combined diff for the session or a chronological view of individual edits. Filter by turn and group changes by subagent. You can open files in your editor or inspect their git diffs.

A file edit marked "Awaiting review" is a proposal. Its proposed change and result remain in the timeline, but it stays out of applied file summaries and undo. When Claude reports structured file diffs for a shell command, they appear under the command and in file summaries. The command shows any count of omitted file diffs; summaries cover the reported diffs only. Shell diffs do not add undo support for those commands.

Claude Code and Codex sessions use Cogpit's history graph and file-operation reversal for undo, redo, and branches. Copilot uses native fork and rewind, with optional file restoration and no redo. Review the restoration controls before rewinding work.

The Worktrees panel under Tools lists active git worktrees, whether they have uncommitted changes, commits ahead, and linked sessions. It also offers PR creation and cleanup controls.

## Browser, terminal, and file editor

The [Browser panel](browser.md) shows the browser your agent is using. Select the same browser and tab to watch it work or interact with the page yourself. The shared default browser retains logins. Named browsers keep separate profiles, and subagents use private temporary browsers.

On desktop, terminals and discovered project scripts share the bottom process panel. Select terminal output to add it to the chat composer.

Claude Code's experimental Code Mode has Claude write and run JavaScript that calls its tools, instead of calling them one at a time. It needs Claude Code 2.1.337 or later and Opus 5.5, Sonnet 5.5 or a later model. Enable **Configuration → Run Claude Code sessions in Code Mode** and new Claude sessions on that machine start in it, in the chat as usual; a session started without it keeps its ordinary tools. A session started in Code Mode continues only while the setting is on: with it off, Cogpit says so and, except for a session signed in to another account, gives the command that continues it in a terminal.

The project file editor reads and writes files within the project, checks modification times to avoid overwriting concurrent edits, and opens Markdown and HTML files in **Preview**. Switch to **Edit** for source, then back to **Preview** to check unsaved edits. HTML previews render static content with local stylesheet links and images. Scripts and remote resources are disabled. Use `@` in the composer to mention a file.

Enable **Configuration → Open files in Cogpit** to route file links, file-change cards, and open-in-editor actions to the built-in editor. On remote devices, it reads the file through the hub proxy.

## Usage and process monitoring

Under **Usage & cost**, select **This session** to see costs for the open conversation and its visible subagents. The day ranges show machine-wide totals. Under **Tools → Activity**, session analytics show available input, output, cache, and context usage, plus tool counts, errors, and duration. Cost estimates use published model prices. If a GPT model has no published USD price, Cogpit leaves cost unavailable. Account plan, credit, and rate-limit data appears where the provider exposes it.

Review an emergency stop in the app menu or command palette. Check the machine and running work before confirming. The result reports failed interruptions and remaining work.

The performance monitor shows CPU, memory, event-loop, stream, and API activity. The desktop app also breaks down Electron process usage. It polls while open.

The process leak monitor flags suspected orphaned agents, browsers, and scripts, with CPU usage, age, and severity. It scans every agent process on the machine, so its header badge appears only once you have a session. On macOS and Linux, Cogpit automatically cleans up orphaned agent session trees only after they are at least 30 minutes old and appear in two consecutive sweeps. Review and clean up other suspected leaks from the monitor.

## Notifications

Cogpit raises notifications when an agent finishes or needs an answer, including sessions started in a terminal. The notification inbox persists in `~/.cogpit/notifications.json`. Read it with `GET /api/notifications`.

Desktop notifications use the Cogpit icon and open the relevant session when clicked. They are suppressed when the window is focused and already showing that session. A headless server falls back to `osascript` on macOS. Other headless systems use push notifications.

### Phone push with ntfy

Phone push goes through [ntfy](https://ntfy.sh) when the desktop is unattended: no window, a locked or suspended screen, or 120 seconds without system keyboard or mouse input. Headless servers count as unattended.

Create `~/.cogpit/push.json` with permissions `0600`. Keep the topic private because anyone who knows it can read its notifications.

```json
{ "topic": "your-private-topic", "publicUrl": "https://cogpit.example.com" }
```

| Key | Environment override | Default | Purpose |
| --- | --- | --- | --- |
| `topic` | `COGPIT_NTFY_TOPIC` | Unset | Enables push. Topic must use `[-_A-Za-z0-9]` and be at most 64 characters. |
| `ntfyUrl` | `COGPIT_NTFY_URL` | `https://ntfy.sh` | ntfy server URL. Self-hosted servers work too. |
| `token` | `COGPIT_NTFY_TOKEN` | Unset | Bearer token for a protected topic. |
| `publicUrl` | `COGPIT_PUBLIC_URL` | Unset | Reachable Cogpit URL for notification links. Without it, pushes have no click target. |

Changes take effect without restarting. Headless services can use the environment variables instead of a config file. No agent notification hooks are required.

## Remote access and multiple devices

Enable Network Access to connect from another device. Remote browser access requires HTTPS. A non-loopback bind requires a network password of at least 16 characters. The [self-hosting guide](self-hosting.md) covers TLS proxies, forwarding headers, password policy, and session expiry.

The device switcher shows one machine at a time. Use `Ctrl+Cmd+1–9` (`Ctrl+Alt+1–9` on Windows and Linux) to select a machine, `Ctrl+Cmd+0` or `Ctrl+Alt+0` to cycle, or swipe sideways with two fingers on the trackpad wherever nothing on screen scrolls sideways. The machines slide past with dots that show where you are; the machine you land on answers as soon as you let go, and a new swipe catches a slide midway. Turn the swipe off under **Appearance**. Up to five machines you opened stay loaded in the background, so switching back finds each one as you left it: the open session, its scroll position and your drafts.

Each machine keeps its own theme. Choosing one under **Appearance** sets it on the machine on screen, so every computer that opens that machine shows it the same way. A machine running an older Cogpit keeps the choice on your computer only. In team edition, members see the machine's theme and can choose another for themselves; only admins change it for everyone.

Under **Devices → Add device**, enter the address of a Cogpit app with Network Access enabled or a headless server. Use its network password for personal edition, or a username and password for team edition. Cogpit checks connectivity, authentication, bootstrap state, and version differences. The hub proxies traffic to the selected device.

To run a headless box from source:

```bash
COGPIT_HOST=0.0.0.0 COGPIT_NETWORK_PASSWORD='your-long-passphrase' bun server/standalone.ts
```

Put HTTPS in front of it for remote browser access. Local-only actions such as revealing a folder or opening an external terminal are hidden when viewing a remote machine.

Claude Code and Codex sessions can be shared with a guest through a passphrase-protected link, including sessions on a hub device. The guest gets access to that session. Manage active shares in **Configuration → Network**.

## Configuration, integrations, and shortcuts

**Connections** under Tools connects your accounts on other services, such as Gmail, ClickUp, Notion or Slack, so Claude and Codex sessions can use them. See [Connections](connections.md).

**Agent files** in the app menu browses and edits the installed CLIs' instruction files, settings, and skills at global and project scope. Commands, agents, themes, and MCP configuration appear for CLIs that support them. Cogpit writes changes to disk when you save.

GitHub, ClickUp, Vercel, and Cloudflare panels are read-only integrations. GitHub uses your authenticated `gh` CLI for Actions, pull requests, and issues. ClickUp uses a personal API token and supports a linked list per project. Vercel uses CLI 50.5.1 or newer and the project linked at the exact session root. Cloudflare uses Wrangler 4.65.0 or newer and the nearest Wrangler configuration in the workspace. The [plugin guide](plugins.md) covers setup, installation from signed `.cogpit-plugin` files, and the SDK for building custom panels. Runtime plugins can be installed through Plugins → Install from file without rebuilding Cogpit.

Press `Cmd+K` to open the command palette. Press `?` to see and change keyboard shortcuts, with conflict detection. **Help & docs** in the ⋯ menu and the command palette (and the **Help** menu in the desktop app) link to this documentation, the shortcuts and the issue tracker. Cogpit includes Layered Black, Layered Light, Default Dark, Deep OLED, and Light themes.
