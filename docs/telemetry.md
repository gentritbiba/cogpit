# Usage data

Cogpit sends anonymous usage data so we can see which agents, models and features people
actually use, and fix what gets in their way. It is on by default. This page lists everything it
sends, how it is handled, and [how to turn it off](#turn-it-off).

## What is sent

Every event carries:

- a random install ID, created on your computer and unrelated to you, your accounts or the machine
- the Cogpit version, edition, and how it runs (desktop app, npm launcher, or from source)
- your operating system, its version to two parts, the processor architecture, and whether it
  runs under WSL
- your language and timezone settings
- your country, region (state or province) and continent

The events themselves:

| Event | When | What it adds |
|---|---|---|
| `app.heartbeat` | When Cogpit starts, then once a day | Whether this is a new install, and the default agent |
| `session.started` | You or an agent start a session in Cogpit | Agent, model, whether that model was picked, effort, permission mode, fast mode, whether it runs in a worktree, and which kind of client started it (desktop, browser, phone, agent) |
| `message.sent` | A message reaches a session | The same, plus whether it started a turn or joined one. When the message picked no model, the model is the one the session last ran on. A message that waited in the queue keeps the kind of client that sent it. Queued messages sent together count as one, from the first one's client |
| `turn.completed` | A turn in a session you started or messaged from Cogpit finishes | Agent, model, effort, how long it took, its input, output, cache and reasoning tokens, whether it ran in fast mode, how many tool calls it made and how many failed, lines added and removed, how many subagents it started, whether it compacted, whether a skill, plugin or MCP server took part (never which one), and how many images you attached |
| `tool.used` | With each finished turn | For each tool the turn used: the tool's name, how often it was called and how often it failed. Only names the agents ship, such as `Bash` or `apply_patch`, are sent; an MCP server's tool counts as `mcp` and any other tool as `other` |
| `agent.status` | A couple of minutes after Cogpit starts, then once a day | For each agent: whether it is installed, whether you are signed in, and its version number |
| `agent.error` | An agent fails to start or a turn fails | The agent, whether it was the start or a turn, the kind of failure (such as not installed, not signed in, or a model that is not available) and its HTTP status code |
| `usage.daily` | Once a day, for the day before | For each agent and model: input, cached input, cache write, output and reasoning tokens, number of responses and sessions, and the estimated cost |
| `feature.used` | You use a feature such as branching a session, answering a permission, sharing a session, opening the Browser panel, saving settings, changing or stopping screen sharing, managing automations or worktrees, or a `cogpit-session` command (including `skydive`, without the instructions) | The feature's name and which kind of client used it |
| `feedback.choice` | Only when you tap an optional answer with usage data on | One `choice` code from the list below |
| `screen.started` | Someone starts watching or controlling this computer's screen: each Screen panel connection, or the first screenshot, display wake, input, Skydive or clipboard request from an agent or other caller after 30 seconds without one | Whether it was a person or an agent, whether it came through another computer acting as a hub, and which screen backend the computer uses (such as `wlr`, `x11`, `macos` or `windows`) |

Onboarding counts three more `feature.used` names once per page load per device. `setup.blocked`
means a completed setup check found no runnable agent. `guide.open` means
the Get started checklist appeared. `guide.folder_ready` means it had a
folder, including an automatic selection. No folder name or path is sent.

The Windows answers are works in PowerShell (`win_shell`), works only in WSL
(`win_wsl`) and neither (`win_neither`). The first-visit answers are expected
built-in AI (`trial_ai`), need setup help (`trial_setup`) and wanted a demo
(`trial_demo`). Opening or dismissing these questions sends no answer or event.
Settings → General can hide feedback links without changing usage data.

Token counts and turns cover only sessions you started or messaged from Cogpit, never agent
work you ran elsewhere. They start from the day Cogpit first sent usage data and are never sent
for days before it.

Model names are sent only when they are a vendor's public model name, such as
`claude-opus-5-5` or `gpt-5.5-codex`. Any other name, for example a local or fine-tuned model,
is sent as `other`.

## What usage data never includes

- prompts, replies, tool inputs or their output
- code, file contents, file or folder names, paths, project or repository names, branch names
- session IDs, titles or anything you typed
- error messages: a failure is sent only as its kind
- the names of skills, plugins, MCP servers or their tools
- your name, email, account IDs for Claude, OpenAI, GitHub or any other service
- your computer's name or user name
- your IP address

Values are checked before they leave: an event property can only be a number, a yes or no, or
a short word such as a model name. Anything else is dropped.

## Where it goes

Cogpit sends events to `telemetry.cogpit.dev`, a service Cogpit runs on Cloudflare. It reads
your country and region from Cloudflare's view of the connection, keeps a copy of each event,
and forwards the events to PostHog for analysis. PostHog's location lookup is off and
it keeps no person profile for these events.

Cloudflare processes your IP to handle the connection. The Worker disables
observability, including invocation logs, for both usage data and direct messages.
It does not save request headers or include your IP in stored records, alerts or
events sent to PostHog.

## Turn it off

Set `COGPIT_TELEMETRY=0`, or the common `DO_NOT_TRACK=1`, in the environment Cogpit starts in.
While it is off Cogpit sends no usage data and writes no usage data file. You can still send a direct message below.

- **Desktop app:** set it where the app can see it. On macOS and Linux that is your login
  environment, such as `~/.profile`, then log out and in again, or start the app from a terminal
  that has it. On Windows, add it as a user environment variable.
- **`npx cogpit` or a headless server:** set it in the shell or the service unit, for example
  `COGPIT_TELEMETRY=0 npx cogpit`.

Development builds, test runs and CI never send anything. `COGPIT_TELEMETRY=1` lets a
development build send, for testing.

Each device in a multi-device hub follows its own environment and sends its own data.

## Files

The install ID is stored in `telemetry.json` in Cogpit's data folder. It also
remembers which sessions you used from Cogpit and when their last reported turn started, so
their tokens and turns are counted once. That list never leaves your computer, and entries
older than 45 days are dropped. Deleting the file gives the
install a new ID.

## Direct messages to the developer

“Talk to the developer” is separate from usage data. Only pressing Send sends
your message, an optional reply email, and, if checked, the displayed Cogpit
version, system name, kernel version and processor architecture of the
computer running Cogpit. Leave out secrets. Cogpit attaches no logs, paths,
conversation content, install ID or account details. This works with usage
data off.

Each Cogpit server forwards one message at a time and allows three attempts
per rolling minute. It remembers only timing and whether a send is in progress.
If the Worker asks it to slow down, it pauses submissions for a minute.

Your Cogpit server forwards it to `https://telemetry.cogpit.dev/v1/feedback`.
The Worker adds the time and country, stores it in private Cloudflare R2
under `feedback/` for 90 days, where the developer reads it. An optional
alert to the developer carries only the storage key. Direct messages never go to PostHog. If you include an email, the developer can
reply by email.
