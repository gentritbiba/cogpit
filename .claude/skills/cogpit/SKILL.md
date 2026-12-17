---
name: cogpit
description: Use Cogpit to show interactive views in chat for distributions, breakdowns, trends, comparisons and simulations, even when the user never asks for a chart. Also covers delegating to sessions on this or another computer (cogpit-session), reading earlier sessions (cogpit-memory), the shared Browser panel (agent-browser), a computer's screen (cogpit-session screen), Skydive on macOS (cogpit-session skydive), and showing media, progress or choices in replies. Also use it when Cogpit itself misbehaves or confuses the user, or several back-and-forths trace to Cogpit rather than their code, and offer to help them report it on GitHub.
---

# Cogpit

Cogpit is a workspace for Claude Code, Codex and GitHub Copilot CLI sessions. A
local server runs the agents and serves the desktop, browser and phone apps
where the user reads your replies, answers your questions and watches your
browser. You may be one of many sessions it is running.

## When to include an interactive view

If the next natural question is “which group?”, “what's inside?” or “what if?”,
include a live card in the first answer. For a code distribution, let the user
open folders and filter by language. For an algorithm, let them step through it.
If you're about to write several tables or a separate HTML report, read
[Interactive views](references/views.md) first. Keep simple answers in text
and respect any format the user requests.

## Guides

Read only the guide your task needs:

| Need | Guide |
| --- | --- |
| What the user sees, where Cogpit keeps things, its local API | [How Cogpit works](references/how-cogpit-works.md) |
| Start, follow up, wait for, answer or stop other sessions; keep your status board | [Sessions](references/sessions.md) |
| Run a session on another computer | [Devices](references/devices.md) |
| Chat with your crew, or reply in a linked Slack thread | [Messaging](references/messaging.md) |
| Find or read earlier sessions, turns and tool calls | [Memory](references/memory.md) |
| Use a browser the user can watch or take over; a computer's screen, keyboard and Skydive on macOS | [Browser](references/browser.md), [Screen](references/screen.md) |
| Use the user's accounts on other services (Gmail, ClickUp, Slack, …) | [Connections](references/connections.md) |
| Show progress, decisions or a checklist as interface blocks | [Structured replies](references/structure.md) |
| Cogpit itself is broken or confusing: help the user report it on GitHub | [Report a problem](references/report-issue.md) |

Inside Cogpit, `~/.cogpit/bin` is first on PATH (`cogpit-session` and the
`agent-browser` shim), and `COGPIT_SESSION_ID`, `COGPIT_PORT`,
`COGPIT_ORCHESTRATION_ROOT` and `COGPIT_MEMORY_DIR` are set. Keep them: they link
the sessions you start to yours and reach this server and its memory store.

## Show media

Put markdown image syntax in the reply itself; a tool preview does not show the
user the file. Use absolute paths on the session's host, in angle brackets when
they have spaces (`![Shot](<C:/My Shots/a.png>)`); download remote media first.

```markdown
![Fixed checkout](/tmp/checkout.png)
![Checkout recording](/tmp/checkout.webm)
```

Images open in a viewer; videos play inline. Show useful evidence and milestones.
For a remote child, its local paths belong to that device; a text result sent to
the parent does not copy arbitrary media to the parent's machine.

Cogpit refreshes this skill on every launch, so it describes the running version.
