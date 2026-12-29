# Browser Panel

A workspace panel that streams the agent's live `agent-browser` session, lets you click and type in it, and manages persistent named browsers with automatic login persistence across restarts.

## Watch and hand control back

**Watch** on a browser call opens its profile on the current device. A unique
matching URL selects the tab. If the original tab is unclear, check the tab
strip. **Take over** holds the profile for this viewer and blocks new agent
commands through the Cogpit shim. In-flight commands can still finish.
**Return to agent** releases control. Closing the stream also releases it.
Tell the agent when you are ready to continue. Agents should wait for that
confirmation and take a fresh snapshot.

## What It Does

The Browser panel displays the agent's Chromium in real time over the `/__browser` WebSocket transport. You can interact directly — click, type, navigate, go back/forward. The agent and you can drive the same browser. Select the same browser and tab to watch and interact with the page the agent is using.

Browser tabs are persistent. The shared `default` browser keeps cookies and localStorage across session restarts. You can create named browsers (`github`, `work-gmail`) for isolated, long-lived work. Subagents get private throwaway browsers (`tmp-*`) that are reaped automatically.

## Reusing human verification

Solve a site's challenge once in a managed browser, then use that same browser for subsequent pages and requests. When headless Chromium cannot pass the challenge, follow the windowed handoff below and keep the browser windowed for the rest of the task. Cloudflare clearance belongs to the site and visitor/device, expires according to the site's configuration, and does not exempt requests from rate limits or stronger checks. Cookie persistence alone does not guarantee that a later browser restart or different machine will stay cleared.

The main agent can read HTML, JSON and other text through the open browser without changing the selected page:

```bash
PORT="${COGPIT_PORT:-$(cat ~/.cogpit/port 2>/dev/null || echo 19384)}"
curl -sS "http://localhost:$PORT/api/browser/sessions/default/request" \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://example.com/api/items","method":"GET"}'
```

An existing tab must match the exact origin. If several match, supply its CDP `targetId`. The endpoint supports `GET` and `HEAD`; request bodies, custom headers and embedded URL credentials are rejected. Native Chromium `fetch` runs in an isolated execution world in the selected tab, uses the browser's cookies and network stack, and retains browser origin restrictions. It never reads or exports the cookie jar, launches a browser, or navigates a tab. Subagents must not use this endpoint to access shared browser sessions.

The result contains `browser`, `targetId`, `state`, `url`, destination `status`, response `headers`, text `body` and `truncated`. HTTP 200 means Cogpit completed the request, even if the destination returned 404 or 500. Responses are limited to 2 MiB and requests abort after 8 seconds. Binary download support is outside this endpoint.

- HTTP 409 with `state: challenge-required` detects Cloudflare's `cf-mitigated: challenge` response header. The helper aborts the download and returns an empty body immediately, so a stalled challenge page cannot prevent handoff. Stop requests to that site, navigate to the returned URL in the same browser, and hand it to the user. Resume only after their confirmation. Other captcha providers and plain block pages require inspection of the destination status/body.
- HTTP 409 with `state: navigation-required` means the site redirected. Use browser navigation before retrying. Fetch redirects are not followed, so the request cannot silently move to a different origin.
- Other errors report invalid input, a stopped browser, missing/ambiguous tabs, timeouts or browser failures. No request is automatically retried.

This local API uses the same Cogpit authorization as the other browser routes. The `curl` request reaches Cogpit; Chromium makes the request to the website. No captcha-solving service or cookie transfer to external clients is involved.

References: [Cloudflare clearance](https://developers.cloudflare.com/cloudflare-challenges/concepts/clearance/), [challenge passage](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/challenge-passage/), [challenge detection](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/).

## The Shim

The agent's PATH includes `~/.cogpit/bin/agent-browser`, a bash script that routes every `agent-browser` call into Cogpit's managed tree. The first call spawns a daemon; that daemon inherits the call's environment, so the shim decides the profile, socket dir, and debugging port at spawn time.

**How it picks a name:** `--session X` or `--session=X` from argv, else `$AGENT_BROWSER_SESSION`, else `default`.

**How it routes:**
- **Named browser** (`agent-browser open …` or `agent-browser --session work open …`):
  - Profile: `~/.cogpit/browser/profiles/<name>` (persistent, survives restarts)
  - Socket dir: `~/.cogpit/browser/run/shared` (shared across all sessions)
  - Sets `--remote-debugging-port=0` so Chromium writes its debugging endpoint to `<profile>/DevToolsActivePort`
  - Opens a real browser window when one can be shown (see "Window or headless" below)
  - Writes `$COGPIT_SESSION_ID` to `<profile>/.driver` (used to show "driven by another session" in the panel)

- **`default` of an agent Cogpit spawned** (`$COGPIT_SESSION_ID` set, even to the empty string): when the server left a note in `~/.cogpit/browser/owners/` — `owners/<session id>`, else `owners/.unowned` — the shim swaps `default` for the profile the note names, in the `--session` argument when the call spelled one and in `AGENT_BROWSER_SESSION`, then routes it like any named browser. Only an edition with accounts writes notes (see "Accounts" below); without one, `default` is the host's own profile. Cogpit's own launch and stop calls unset the variable, so they always reach the browser they name.

- **Throwaway browser** (`agent-browser --session tmp-abc123 open …`):
  - Socket dir: `~/.cogpit/browser/run/<cogpit-session-id>`, or `run/shared` when `$COGPIT_SESSION_ID` is not a valid id
  - No profile (no persistent data)
  - No debugging port override (invisible to the panel)

**One daemon per browser.** agent-browser's daemon clears the socket it starts on, so two calls that both find no daemon for a browser would each start one and orphan the first, Chromium and all. When a managed browser's daemon is not up, the shim takes a lock beside its socket (`<socket dir>/<name>.starting`, holding the shim's pid) and runs that first call to completion before releasing it; a call that meets the lock waits and then joins the daemon the first one started. A lock whose holder died is broken at once, and one held for more than 30 seconds is broken too. The sweeper backs this up: it reads each running agent-browser daemon's `AGENT_BROWSER_SESSION` and `AGENT_BROWSER_SOCKET_DIR` from the process table and kills any daemon of this tree, older than a minute, that its browser's pid file does not name. It uses SIGKILL, because a stray that shut down cleanly would delete the socket and pid file it shares with the daemon that owns them. Windows is exempt: there a daemon binds a port hashed from its browser's name, so a second one cannot start.

**Two fall-through paths** run the real binary unmanaged, leaving the environment alone:
- Neither `$COGPIT_BROWSER_HOME` nor `$HOME` is set, so there is no tree to route into.
- The name fails `^[a-z0-9][a-z0-9_-]{0,39}$` — `agent-browser --session 'My Browser'` runs unmanaged.

(A third case is not a fall-through: if the real binary the shim was generated against is gone or resolves back to the shim itself, it exits 127 and asks you to restart Cogpit.)

`$COGPIT_BROWSER_HOME` overrides `~/.cogpit/browser` for the whole tree, in both the shim and the server. It is what the test suite sets; there is no reason to set it by hand.

### Windows

The same routing ships as a Node script, `~/.cogpit/bin/agent-browser-shim.mjs`, with two launchers beside it: `agent-browser.cmd` for cmd.exe, PowerShell and Cogpit's own launch and stop calls, and a bash delegate under the bare name for Git Bash, which some agent shell tools use there. Both call `node`, which agent-browser itself needs on PATH to start its daemon. The tree defaults to `%USERPROFILE%\.cogpit\browser`.

Cogpit resolves the real binary to something CreateProcess can launch: an `agent-browser.exe` on PATH, or the native binary npm vendors under `node_modules\agent-browser\bin` next to its `.cmd` shim. A `.cmd` with nothing beside it is run through cmd.exe with every argument quoted.

agent-browser's daemon listens on a loopback TCP port there rather than a unix socket, and writes `<name>.port` next to `<name>.pid`. The port is a hash of the browser name alone, so two Cogpit trees on one machine using the same name would collide. Windows has no process groups, so a daemon is stopped with `taskkill /t`, which takes its Chromium with it; the `ps` guard against recycled pids becomes a `Get-CimInstance Win32_Process` lookup.

### Window or headless

Every browser Cogpit launches is headless; nothing appears on the desktop, and the panel is how the user watches. A window is opened only on request, and only for one reason: agent-browser's own download is Chromium's headless shell, its user agent says `HeadlessChrome`, and bot checks such as Cloudflare's challenge page refuse it outright, so a human clicking "Verify you are human" in the panel loops forever. When the agent hits such a check it closes the browser and relaunches it with `COGPIT_BROWSER_HEADED=1` set on the `open` call, then asks the user to pass the check in the window or in the panel. The variable is read on the call that spawns the daemon, so it has to accompany the launch; the browser stays windowed until it is closed.

A window needs a full browser, which Cogpit looks for at startup: `Google Chrome.app` or `Chromium.app` in `/Applications` or `~/Applications` on macOS, `google-chrome`, `google-chrome-stable`, `chromium` or `chromium-browser` on PATH on Linux. When the request is honoured the shim sets, for named browsers only:

- `AGENT_BROWSER_HEADED=1` and `AGENT_BROWSER_EXECUTABLE_PATH=<that browser>`
- `--disable-blink-features=AutomationControlled` alongside the debugging port. Chromium reports `navigator.webdriver = true` whenever a debugging port is open, even in a normal window, and Cloudflare's Turnstile fails on that flag alone (error `600010`, "There was a problem with verification"). The person driving the panel is not automation, so the flag is off.

The window opens behind Cogpit without taking focus; the panel streams it the same way it streams a headless page, and you can use the window directly too. On Linux the shim only opens a window when `$DISPLAY` or `$WAYLAND_DISPLAY` is set in the agent's environment; a box with no display, or a machine with no full browser, stays headless whatever the variable says. Throwaway `tmp-*` browsers are always headless, and so is Windows for now: the Node shim does not look for a browser.

The visible browser is resolved once, when the shim is written at startup. Install Chrome and restart Cogpit to pick it up.

## Browser Types

| Type | Visibility | Persistence | Socket Dir | Profile | Use |
|------|------------|-------------|-----------|---------|-----|
| `default` | Panel; a window only on request | Persistent | `run/shared` | `profiles/default` | All work needing login, default choice |
| Named (e.g., `github`) | Panel; a window only on request | Persistent | `run/shared` | `profiles/github` | Isolated accounts, long-lived work |
| Throwaway (e.g., `tmp-s1`) | Hidden | None | `run/<session-id>` or `run/shared` | None | Subagent scratch work, auto-cleanup |

Subagents must use `--session tmp-<short-id>` and close when done. In sessions Cogpit starts through the SDK, recognized subagent browser calls are redirected onto a `tmp-` browser before they run. See "What every agent is told" below for coverage and limitations.

### When a throwaway is reaped

A process that owns one Cogpit session receives a real `COGPIT_SESSION_ID`. Codex threads resumed from disk also receive their id through thread configuration. Their throwaways land in `run/<session-id>`, which the sweeper reaps within 60 seconds of the session ending. The shim writes the session's `COGPIT_PORT` into its tree as `.server`; a Cogpit that quits reaps only the trees naming its own port and leaves the rest, such as another Cogpit's sessions on this machine, to the sweeper. Shared processes without a per-thread override use an invalid id; their throwaways land in `run/shared` and are reaped when Cogpit exits.

Neither waits on those alone. The shim touches `<name>.used` beside a throwaway's pid file on every call, and the sweeper closes any throwaway not called for 30 minutes (falling back to its pid file's age when it has no `.used`), in `run/shared` and in a live session's directory alike: a session can stay live for days, and a Cogpit that crashed never reached its exit. The files outlive a restart, so the first sweep after one closes whatever went idle while Cogpit was down, and it reaps the directories of sessions that are no longer live. A daemon whose directory went with it, or that its pid file stopped naming, is a stray and is stopped too (see "One daemon per browser").

### Accounts

In personal edition every agent's `default` is the host's own profile. An edition with accounts gives each account a profile of its own instead, through the `browsers` member of the edition seam, and core turns that into notes for the shim (`server/browser/owners.ts`):

- As Cogpit spawns an agent it writes `owners/<session id>` naming the session owner's profile, whoever sent the prompt, and `owners/.unowned` naming the profile for an agent it cannot tie to an owner: a shared Codex app-server thread before it is resumed from disk, Copilot, or a session nobody owns. The edition names these profiles and reserves their names, so nobody can create one first. A note is refreshed at every spawn, so a session that changes owner browses as the new owner from its next start; the sweeper drops the note of a session that is neither live nor started within the hour.
- Who sees and uses which browser is decided per browser (`server/browser/access.ts`). Whoever administers the server owns every browser, including the host's `default`, which keeps the machine account's logins. Anyone else owns their own profile and the browsers they create from the panel (the registry records the creator), may drive a browser that a session they can interact with last drove, and may only watch one that a session they can only view last drove. The host's `default` is never theirs, whichever session drove it. Changing a note, archiving and deleting stay with owners: a grant on a session reaches no further than driving its browser.

Every agent still runs as the same OS user. Separate profiles keep browser state (cookies, logins, history) and what the panel shows apart; they do not separate the OS, so an agent can still read another profile's files under `~/.cogpit/browser/profiles/`.

### One Cogpit reaps, the rest do not

`run/<session-id>` names a session only the process that started it knows about, so a second Cogpit on the same tree would read every one of them as finished. Reaping is single-owner: `~/.cogpit/browser/sweeper.owner` names the holder by pid and start time, a holder whose process is gone can be taken over, and a non-owner still installs the shim and writes the plugin but never sweeps and never stops a named daemon on the way out. The standard Electron dev flow (Vite plus the app server) runs two instances, which is exactly the case this protects.

## File Layout

```
~/.cogpit/browser/
  profiles/
    default/            # Persistent Chromium profile (cookies, localStorage, etc.)
      DevToolsActivePort    # Written by Chromium; contains the CDP debugging port
      .driver               # Cogpit session id of the last call routed through the shim
                            #   (empty when the caller owned no session, and after a
                            #    stop that went through Cogpit; its mtime is lastUsedAt)
    <name>/             # One per named browser
      ...
  run/
    shared/             # Sockets and pid files for named-browser daemons
      default.pid
      github.pid
      ...
    <session-id>/       # Throwaway browsers for one Cogpit session
      tmp-abc123.pid
      ...
  owners/               # Only with accounts: the profile each session's `default` opens
    <session-id>        #   one line, a profile name
    .unowned            #   the profile for agents no note names
  sessions.json         # Metadata: notes, creator, createdAt, last URLs, archive/restore timestamps
  sweeper.owner         # pid + start time of the Cogpit allowed to reap this tree

~/.cogpit/bin/agent-browser    # The shim (bash), regenerated on Cogpit start
```

`lastUsedAt` in the API is the mtime of `.driver`, not a field in `sessions.json`.

The browser picker has search and a bounded, scrollable list. Running browsers appear first after `default`. Stopped named browsers move to **Archived** after 24 hours without activity. The current selection stays visible. Search includes archived browser names and notes; selecting an archived result restores it before switching. A row's archive button hides a stopped browser immediately without deleting its profile or saved logins. Running browsers must be stopped before they can be archived.

`PATCH /api/browser/sessions/:name` accepts `{ "archived": true }` or `{ "archived": false }`. Explicit archive and restore timestamps persist in `sessions.json`; automatic archiving is computed from `.driver` activity, the last restore, or creation time when there is no activity. Profiles created through the CLI without registry metadata use their directory creation time as a fallback. New agent activity makes an archived browser visible again. Default and running browsers are never archived. No browser processes are stopped by archiving.

## How the Panel Attaches

1. Cogpit prepends `~/.cogpit/bin` to the agent's PATH. Per-session processes also receive `COGPIT_SESSION_ID`. A shared process starts without a session owner. For Codex, thread configuration explicitly reapplies the managed PATH after shell snapshots, which can otherwise move the ordinary browser binary ahead of the shim. Threads resumed from disk also receive their session id through this configuration.

2. When the agent calls `agent-browser`, the shim routes it into the tree above. The first call spawns a Node daemon on a Unix socket plus one Chromium. Chromium writes its debugging endpoint (`ws://127.0.0.1:<port>/devtools/browser/<id>`) to `<profile>/DevToolsActivePort`.

3. The panel opens a second CDP WebSocket client to that endpoint — it does not interfere with the agent's own connection. The CDP client:
   - Discovers page targets (browser tabs)
   - Attaches to each one
   - Starts a screencast of the most recently created tab (or one you pick)
   - Forwards mouse, wheel, and keyboard events
   - Handles navigation and history

4. Frames travel to the panel as binary on the `/__browser` WebSocket: a 4-byte header length + JSON header (device size, target id, scale/scroll) + JPEG bytes.

5. The panel maps your pointer clicks and keystrokes back to device coordinates using the frame header's scale and scroll offsets.

6. Clipboard crosses by hand, because the page's own clipboard belongs to a headless Chromium and holds nothing the user ever copied. A paste over the viewport is claimed from the `paste` event, sent as text, and inserted with `Input.insertText`. A copy or cut goes the other way: the server reads the page's selection and hands it back for the viewer to put on its own clipboard. That is also what makes the panel work from a remote device, where the two clipboards are on different machines.

The connection works over the hub for remote devices; the hub route matcher is `^/hub/[^/]+/(__pty|__browser)$`.

The retry loop is server-side, not in the panel: while a browser is stopped the server polls every 2 seconds and attaches as soon as it answers, so a browser the agent opens on its own appears without any user action. An attach that stalls is abandoned after 10 seconds and the poll resumes; individual CDP calls give up after 10 seconds so a wedged Chromium cannot hold a socket open.

Screencast frames are capped at 1920 device pixels on each side (JPEG, quality 80), so a very large panel on a retina display streams at that ceiling rather than at its full pixel count.

## Viewport Emulation

Opening or resizing the panel applies its aspect ratio to the page viewport.

**What changes:**
- The panel sends `viewport` messages whenever it resizes or you drag its splitter.
- The CDP client runs `Emulation.setDeviceMetricsOverride` with the panel's dimensions (clamped to 1024–4096 width, scaled to panel aspect ratio, dpr clamped to 1–2).
- The page re-renders at the new size.

Screenshots and explicit agent viewport changes can resize the page independently.
Cogpit coalesces those resize events, reads the current page dimensions and scale,
and synchronizes its streaming client's emulation state. The panel then fits the
whole page, letterboxing when its aspect ratio differs, instead of cropping it
using stale dimensions. Resizing the panel applies the panel's aspect ratio again.

**What the agent sees:** After opening or resizing the panel, `window.innerWidth` and page breakpoints reflect the panel's emulated size. Later screenshot or agent viewport changes are preserved until the next panel resize.

**When you close the panel:** The CDP client reads the page's original layout metrics (`Page.getLayoutMetrics`) and `window.devicePixelRatio` lazily, immediately before its first override. It restores those values when it un-follows or closes, unless it has observed a later external resize, in which case it preserves that newer size. The agent's own viewport settings survive a panel open-and-close. A tab the panel never followed is never measured and never touched.

Panel-driven emulation has a minimum width of 1024 pixels to keep desktop breakpoints in narrow sidebars. Height follows the panel's aspect ratio, and both dimensions are capped at 4096. Later agent viewport changes retain their own dimensions.

## What Every Agent Is Told

The browser guide lives in the `cogpit` skill (`references/browser.md`, then `references/browser-advanced.md`), but skill loading is lazy: only its `description` reaches the model, and the body loads only if the model chooses to read it. The essential live-browser and subagent rules also travel outside the skill, through the SDK, in `server/browser/agentContext.ts`:

- **`BROWSER_CONTEXT_APPEND`** — a short guide appended to the system prompt (`systemPrompt: { type: "preset", …, append }`) on every request. It explains that the agent and user share browser state but can select different tabs, suggests live demos, website testing and research, and describes persistent signed-in workflows. Agents can sign in with credentials they have permission to use. If the user requests control or needs to complete a step, the agent names the browser and tab, pauses until the user confirms, then selects that tab and takes a fresh snapshot. It also covers browser ownership, leaving the default browser running, and the limits of awareness: website snapshots cannot reveal whether the user opened the panel or what Cogpit's layout looks like. None of this depends on reading a skill.
- **`browserPreToolUseHook`** — a `PreToolUse` hook on the shell tool. When the call comes from a subagent (`agent_id` present; the main thread has none), a shared shell scanner distinguishes executable words from arguments, comments and redirection targets. Direct `agent-browser` calls, including quoted executable paths and calls through supported `env`, `command`, `exec`, `npx` and `bunx` forms, are rewritten onto `tmp-<agent-id>` via `updatedInput`. `additionalContext` tells the subagent which browser it actually got. Valid literal `tmp-*` calls stay unchanged.

Ordinary mentions in recognized data commands, such as `git commit -m "fix agent-browser"`, `rg agent-browser server`, and `cat /tmp/agent-browser`, pass unchanged. The same scanner keeps those mentions out of panel captions. Quoted separators stay inside their argument, so `agent-browser fill @e1 "a; b" --session work` can be redirected safely. Quotes alone do not make text inert: `sh -c 'agent-browser open x'` executes it.

The scanner is deliberately bounded. It denies browser-bearing commands involving interpreters, command substitutions, heredocs, unsupported launchers or unsupported compound shell syntax. An unfamiliar command receiving browser text is ambiguous, rather than assumed to consume it as data. It also denies dynamic browser arguments, malformed or duplicate session flags, and invalid browser names, even when the first flag starts with `tmp-`. It validates the whole command before returning edits. Split denied browser work into direct calls with literal arguments; a denial never returns a partial rewrite.

This hook prevents mistakes in recognizable shell calls, not arbitrary program execution. Browser launches hidden inside scripts, aliases, other tools, or dynamically constructed executable names cannot be fully classified from a Bash command string. The hook cannot guarantee isolation against those paths. Strict isolation would require separate subagent processes with enforced browser access boundaries; an identical inherited environment and a PATH shim cannot supply that.

Hooks were chosen over `canUseTool` because the CLI skips `canUseTool` entirely under `bypassPermissions`, which is Cogpit's common mode; hooks fire in every permission mode.

Both are registered only when `agent-browser` is installed — the gate is the shim's presence (`browserShimInstalled`) — so a machine without it pays nothing. `cogpitAgentEnv` still puts `~/.cogpit/bin` first on PATH there, because the `cogpit-session` CLI lives beside the shim.

Codex app-server sessions receive the same browser guide through `developer_instructions`, on new threads and threads resumed from disk. Cogpit reads the effective project configuration first, appends the guide to existing developer instructions, and preserves configured tool paths after prepending the shim. The guide is appended only when the shim exists; the PATH, `COGPIT_SESSION_ID` and `COGPIT_PORT` overrides are set whenever `~/.cogpit/bin` exists, for the `cogpit-session` CLI. This does not install the SDK's subagent hook in Codex: its `tmp-` rule remains an instruction, not an enforced redirect. New threads served by a shared process have no browser driver identity until resumed from disk, because their id is not known at launch.

An already-loaded Codex thread retains its original configuration when rejoined. Restart Cogpit after upgrading to apply the browser configuration to existing threads; a follow-up message alone does not retrofit a loaded thread.

Agents launched outside Cogpit, legacy `exec` fallbacks, and other non-SDK integrations still need the installed skill for guidance. The SDK hook applies only to SDK sessions.

## Agent Skill

Cogpit ships one skill, `cogpit`, and copies it into each agent CLI's global skills directory (`~/.claude/skills`, `~/.codex/skills`, `~/.copilot/skills`, `~/.gemini/config/skills`) **automatically on every launch**. Sessions Cogpit starts, one-shot runs and agents started outside Cogpit all read that copy. Its `SKILL.md` is a short index; the browser guide is `references/browser.md`, with advanced procedures in `references/browser-advanced.md`, and agents load each only when needed.

The refresh writes into every existing agent config root and is idempotent: an unchanged file is left alone, and one CLI failing does not stop the others. Custom configured homes are respected, including isolated provider accounts when their worker starts; when the Claude home an SDK session inherits (`CLAUDE_CONFIG_DIR`, else `~/.claude`) differs from the configured one, both get the skill. Unrelated skills and files are left alone; linked source files are updated without replacing their symlinks. No network download is needed: the Markdown is embedded in the Electron, npm and headless server bundles by `sync-cogpit-skill`.

Earlier releases also installed `cogpit-browser`, `cogpit-sessions` and `cogpit-memory` as separate skills and passed a duplicate copy to SDK sessions as a plugin under `~/.cogpit/browser/plugin`. On launch Cogpit deletes those copies only where a file still matches a version it shipped (`server/agents/retiredSkillFiles.ts`), removes the emptied directories and any link that pointed at a directory it just removed, and deletes the old plugin directory.

The **Agent skill…** browser menu and `POST /api/browser/skill/install` remain available for an immediate refresh or an explicit install into a missing config root.

The browser guide covers:
- What the Browser panel is and to mention it when starting browser work
- Default browser semantics and login persistence
- Named browsers: `--session name`, list via `GET /api/browser`, add notes via `PATCH`
- **Subagent rule**: `--session tmp-<short-id>`, `close` when done, never touch `default` or named browsers
- Flags never to pass: `--profile`, `--state`, `--session-name`, `--args`, `--headed`
- Headless by default: relaunch with `COGPIT_BROWSER_HEADED=1` only for a bot check the user must pass, and close it afterwards
- Signing in with authorized credentials and handing control to the user when needed or requested
- Marking up screenshots: inject an SVG overlay with `eval --stdin` to box, circle or point an arrow at elements, capture, then remove it

The standard `agent-browser` skill still applies for all commands.

## REST API

Every route checks the caller against the browser it names (see "Accounts"); in personal edition the one trusted owner owns every browser. The list holds only what the caller may see, each entry with `control` (`watch`, `drive` or `own`), `mine` on the caller's own profile and `account` on an account's own; a driver session the caller may not see is left out, and so is `binaryPath` for anyone who does not administer the server. `launch`, `stop` and `request` need `drive`; `PATCH` and `DELETE` need `own`. A browser the caller may not see answers like a session they may not see (404), one they may only watch answers 403 at their level, and changing or deleting a browser they do not own answers 403. Creating a browser records the caller as its owner; a name the edition hands out cannot be created, and nobody removes or archives their own profile. The skill routes stay with whoever administers the server. Failures send JSON errors with status codes.
There is no host gate: when `agent-browser` is not on the machine, status still answers 200 with `installed: false` and `binaryPath: null`, and the panel offers the install path from its empty state.

| Method | Route | Body | Response | Notes |
|--------|-------|------|----------|-------|
| GET | `/api/browser` | — | `{installed, binaryPath, sessions:[...]}` | Status for the panel |
| POST | `/api/browser/sessions` | `{name, note?}` | 201 info / 400 invalid / 409 exists | Create named browser |
| PATCH | `/api/browser/sessions/:name` | `{note?}` | info / 404 not found | Update note |
| DELETE | `/api/browser/sessions/:name` | — | 204 / 400 if default | Delete browser (stops it first) |
| POST | `/api/browser/sessions/:name/launch` | `{url?: string}` | 200 `{ok:true}` / 400 bad url / 502 would not start | Launch or reopen browser (default `about:blank` or last URL) |
| POST | `/api/browser/sessions/:name/stop` | — | 200 `{ok:true}` | Stop the daemon (profile preserved) |
| GET | `/api/browser/skill` | — | `{targets:[{kind, label, configRoot, installed, automatic}]}` | Where the skill can go, and where it already is |
| POST | `/api/browser/skill/install` | `{target: "claude"\|"codex"\|"copilot"\|"all"}` | `{paths}` | Copy the `cogpit` skill to `~/.claude/skills` etc. |

URL length is capped at 2048 characters. Names are validated; `default` cannot be deleted. Launch URL schemes are allow-listed (`http`, `https`, `about`); a url with no scheme gets `http://` when it is loopback (`localhost`, `127.x`, `0.0.0.0`, `::1`) and `https://` otherwise, so `example.com:8080` becomes `https://example.com:8080` while `localhost:3000` becomes `http://localhost:3000`.

`launch` is not fire-and-forget: it waits for the shim, so a browser that fails to start answers 502 with the CLI's stderr. `DELETE` stops the browser before deleting its profile — that ordering lives in the route, so a live Chromium is never writing into a directory that is being removed.

`skill/install` refreshes the `cogpit` skill immediately; the session CLI startup hook does the same on every launch. `"all"` covers every CLI whose config root already exists — a CLI you do not have is skipped rather than created — while a single target creates the directory it needs. `automatic` marks the CLIs whose config root exists, which the launch refresh already reaches.

## Security

- The `/__browser` transport inherits the PTY authorization gate, but tells the edition it is a browser viewer, so an account without terminal access can connect. The socket then asks what its caller may do with the browser it names: one they may not see is closed with 1008, one they may only watch streams frames and lets them pick the tab they watch while every input, navigation, resize and launch is dropped. It asks again at every 5-second recheck, so a revoked or lowered grant takes effect there.
- With accounts, the REST routes are open to every signed-in account and each handler checks the browser it names; the skill routes stay with whoever administers the server.
- CDP listens only on `127.0.0.1` without auth — the same local-user boundary as the agent-browser process itself.
- Browser names and session ids are validated before touching the file system.
- Startup refresh writes only the `cogpit` skill into existing agent config roots, and removes only unmodified copies of the skills it replaced. It does not change agent settings or unrelated skills.
- `default` cannot be deleted via any API.
- When a Cogpit session is revoked, its open browser panel connection is closed immediately and stops receiving video.

## Troubleshooting

Everything below goes through Cogpit's own stop, which is the only supported way to end a managed browser. Cogpit refuses to signal a process whose `ps` line does not contain `agent-browser`, so a stray `kill` by hand loses that guard — and the daemon is the `agent-browser` Node process recorded in `~/.cogpit/browser/run/shared/<name>.pid`, not the Chromium under it. Never `killall` a Chromium: it takes down every headless browser on the machine, including ones nothing here owns.

**Stopping a browser**

Use the panel's Stop button, or:

```bash
PORT="${COGPIT_PORT:-$(cat ~/.cogpit/port 2>/dev/null || echo 19384)}"
curl -s -X POST "http://localhost:$PORT/api/browser/sessions/default/stop"
```

Stop closes the browser politely, then SIGTERMs the daemon and SIGKILLs it if it has not gone within 3 seconds. The profile — and every login in it — is untouched.

**Browser shows as stopped even though the agent is using it**

The server polls every 2 seconds while stopped, so this resolves itself unless something is actually wrong:
- The daemon may have crashed and left its pid file behind. Stop the browser as above; the sweeper also drops dead pid files every 60 seconds.
- The profile may be in use by a Chromium started outside Cogpit (a manual `agent-browser` run with its own `--profile`). Close that one and try again.

**The panel is blank or frozen**

A stale `DevToolsActivePort` file can make the attach fail:
- Stop the browser (panel button or the `stop` route above).
- Delete the stale port file: `rm ~/.cogpit/browser/profiles/default/DevToolsActivePort`.
- Reopen the browser from the panel.

**A site's human-verification loops or says "There was a problem with verification"**

The browser is running headless, which is the default. Close it and relaunch it with `COGPIT_BROWSER_HEADED=1 agent-browser --session <name> open <url>`, then pass the check in the window or the panel. If no window appears, check `~/.cogpit/bin/agent-browser` for an `AGENT_BROWSER_HEADED=1` line: when it is missing, Cogpit found no full Chrome or Chromium at startup (see "Window or headless"). On Linux, also make sure the agent's environment has a display.

**"agent-browser" not installed on this machine**

The panel shows an install prompt and a command to run:
```bash
npm i -g agent-browser && agent-browser install
```
Reload Cogpit once installed — the shim is written at startup and only when the real binary is on PATH. The panel's "Install the agent skill…" button opens the same dialog as the browser menu's **Agent skill…** item, which copies the `cogpit` skill into a CLI's global skills directory. Existing agent config roots are already refreshed automatically on launch.

**Full reset**

If a browser is in a bad state, stop it and delete its profile:
```bash
# Stop it first (panel button, or the stop route above), then:
rm -rf ~/.cogpit/browser/profiles/<name>
```

The shim recreates the profile on the next `agent-browser` call for that name — no restart needed. Logins and data are lost.
