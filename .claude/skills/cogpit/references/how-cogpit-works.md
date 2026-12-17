# How Cogpit works

## The pieces

- **Server.** One Cogpit server per machine starts the agent CLIs, reads their
  transcripts and serves the apps. Its port is `$COGPIT_PORT`, else
  `~/.cogpit/port`, else `19384`. Never stop, restart or kill the Cogpit server
  or app from a session: yours runs under it, and a restart stops every session
  that was mid-turn.
- **Apps.** The desktop app, a browser tab (`npx cogpit`) and a phone all show
  the same server, and the user may be on any of them.
- **Settings.** Open the gear menu on desktop or tap the gear on mobile.
  General has editor and terminal preferences. Appearance and Shortcuts save
  immediately. Agents has setup, accounts and executables. Integrations has
  plugins, search by meaning and Slack links. Sharing has network access,
  shared sessions and screen sharing on the local machine.
- **Feedback.** People can choose Talk to the developer from Help, the
  command palette, Settings → General or the Get started checklist. Only
  the person should send the message. Email and the displayed system details
  are optional. It works with usage data off. General can hide the onboarding
  links. Optional one-tap answers on first visit and after a failed Windows
  setup recheck appear only with usage data on. If a device or account changes,
  copy the draft before reopening the form. A delivery timeout leaves the
  draft in place and does not retry. The message may already have arrived.
- **Agents.** Claude Code, Codex and GitHub Copilot CLI, each with the user's
  own login. Transcripts stay where each CLI writes them (`~/.claude/projects`,
  `~/.codex/sessions`, `~/.copilot/session-state`); Cogpit reads them in place.
  When one is missing or signed out, point the user at Settings → Agents or
  ⌘K → "Check agent setup", which show each CLI's state and the command that
  fixes it. `GET /api/agent-check` returns the same as JSON, read from local
  state without calling a model.
- **Devices.** One Cogpit can switch between other machines that run Cogpit,
  from the device menu, ⌃⌘1–9 (Ctrl+Alt+1–9) or a two-finger sideways swipe. Machines already
  opened stay loaded, so switching back finds them as they were. Each session
  runs on one machine, and its file paths belong to that machine. Each machine
  keeps its own theme (`GET`/`PUT /api/appearance`), so it looks the same from
  every computer that opens it.

## What the user sees

- Your replies render as Markdown. Your tool calls, command output and diffs
  appear in the timeline under each turn, so a reply does not need to repeat
  them.
- `![alt](/absolute/path)` shows images and videos inline, and the
  [structured blocks](structure.md) render as cards, and a
  [`cogpit-view` block](views.md) runs as a live page. Enabled Cogpit plugins can
  add their own fenced blocks; their instructions appear in your context while
  they are installed.
- Finishing a turn, or asking through your CLI's own question and approval
  tools, notifies the user, and pushes to their phone when they set that up.
  Those questions appear above the composer until answered.
- The user can send messages while you work. Depending on the agent, a message
  joins your running turn or waits for it to end.
- The Library panel keeps what your replies share, per session, project or
  everywhere: images and videos you show with `![alt](/absolute/path)`, links,
  absolute-path links to documents (reports, PDFs, HTML, Markdown, CSV) and
  views. It copies local media and documents into `~/.cogpit/library`, so a
  screenshot under `/tmp` outlives a reboot. Code blocks, inline code and
  `file:line` references are not collected. To keep something for the user,
  link it in your reply.
- Panels beside the chat show the files you changed per turn, git worktrees,
  terminals and project scripts, the [Browser panel](browser.md), and
  integrations such as GitHub pull requests, ClickUp, Vercel and Cloudflare.
- On desktop, **Browser** is in the header. The three-dot **Tools** menu
  holds **Project files**, **File changes** when available, and Connections.
  In Project files, **From agents** opens Library. Markdown and HTML open in
  **Preview**. HTML previews show static content without scripts or external
  requests. **Edit** switches to source. On a phone use Workspace. Controls
  depend on the user’s permissions.
- The Crew icon opens linked sessions. Its dot shows blocked members (amber),
  running work (green) or unread results (blue).
- The desktop header holds Home, the session menu and workspace tools. The
  sidebar button beside Home shows or hides the list, newest sessions first.
  Pick a project at the top of the sidebar, use **New** to start a session or
  expand **Crew** on a session to see its members.
- Home and sidebar search share session history and find current board notes.
  With at least two characters, **In conversations** also finds stored conversation
  text. Select a snippet to open its turn; archived text opens read-only. Meaning
  matches have a small marker. Without embeddings, keyword matches still work.
  Older devices may show only the session list.
- Sessions you start with `cogpit-session` are linked to yours and appear as
  your crew.

## Where Cogpit keeps things

| Path | Contents |
| --- | --- |
| `~/.cogpit/bin` | `cogpit-session` and the `agent-browser` shim, rewritten on every start |
| `~/.cogpit/browser` | Browser profiles and their logins |
| `~/.cogpit/workspaces` | Worktrees for tasks other devices sent to this one |
| `~/.cogpit/views` | [Interactive views](views.md): each view's source and built versions |
| `~/.cogpit/library` | The Library: what replies shared, and its copies of shared local files |
| `~/.cogpit/notifications.json` | The notification inbox |
| `~/.cogpit/port` | Port of the running server |

Do not edit these by hand; Cogpit owns them.

## The local API

Prefer the CLIs: `cogpit-session` for sessions and devices
([sessions.md](sessions.md)), `cogpit-memory` for history
([memory.md](memory.md)) and `agent-browser` for browsers
([browser.md](browser.md)). They wrap the server's HTTP API at
`http://localhost:$PORT/api/`. `cogpit-session help` lists every command.
