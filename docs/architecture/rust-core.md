# Rust core

Cogpit's server is TypeScript. One part of it runs in Rust: `cogpit-core`, a
small program the TS server starts beside itself (a *sidecar*) and talks to
over loopback. The crates are mapped in [crates/README.md](../../crates/README.md).

## In plain words

**What runs in Rust.** Two things the UI uses all the time:

- the terminals in the Terminal panel: starting shells in a pseudo-terminal,
  streaming their output, scrollback;
- files and git for the UI: images and video from disk (with byte ranges, so
  video can seek), file contents, the project file list, reading and saving a
  project file, git status and git diff.

**Why these.** They hold no agent state, so they move without touching the
dispatcher, and they are the server's bulk I/O. In Rust they run on their own
threads: a terminal printing hundreds of megabytes or a large file listing no
longer competes with the TS event loop that drives the agents. Terminals also
drop node-pty, a native addon that had to be rebuilt for every runtime
(Electron, Node, Bun) and could not keep a shell alive under Bun at all.

**What stays TypeScript.** Everything else: authentication and the security
headers, the route registry, the team edition's policies, the agent runtimes,
plugins and the UI. The TS server is the only front door. Core listens on
`127.0.0.1` only, answers only requests that carry the secret TS gave it at
boot, and never calls back into TS.

Each port deletes the TypeScript it replaces in the same change, so there is
never a second implementation to keep in step.

## How a request reaches core

```
renderer / iOS / hub ──HTTP+WS──> TS server (front door)
                                     │ ported routes and sockets are forwarded
                                     ▼
                              cogpit-core (Rust, axum + tokio)
                              127.0.0.1:<ephemeral>, per-boot secret
```

1. The request arrives at the TS server like any other: security headers,
   body limit, authentication and edition policy run first.
2. Its route id in `server/api-routes.ts` points at a handler that only
   forwards, for example `server/routes/core-files.ts`, which calls
   `forwardToCore(req, res, "/v1/files/…")`.
3. `forwardToCore` (`server/core/forward.ts`) sends it to core with the
   secret and the authenticated principal, and streams the answer back.
4. Core's router (`crates/cogpit-core/src/routes/mod.rs`) hands it to the
   feature crate mounted at that path.

A terminal is a WebSocket: `/__pty` ends at the TS server
(`server/socketTransports.ts` → `server/pty-socket.ts`), which authorizes every
frame and relays the connection to core's `/v1/pty/ws` with `relayToCore`.

## Where the binary comes from

| How Cogpit runs | Which `cogpit-core` | How the server gets it |
| --- | --- | --- |
| From a checkout: `dev`, `test`, `serve`, `electron:dev`, `electron:preview` | the newest of `target/{debug,release}` (or under `CARGO_TARGET_DIR`) | the supervisor finds the Cargo workspace above the server code |
| The desktop app (Electron) | `resources/bin/cogpit-core` in the installed app | the main process passes it to the server worker as `coreBin` |
| npm `cogpit` | `dist/core/<platform>-<arch>/cogpit-core` | the launcher passes it as `coreBin` |
| AUR `cogpit-server` | `/opt/cogpit-server/bin/cogpit-core` | the systemd unit runs `server/standalone.ts --core-bin …` |
| Team installer (`editions/team/deploy/install.sh`) | `<release>/target/release/cogpit-core`, built on the host | found like a checkout build |

`COGPIT_CORE_BIN` overrides all of them; it is for pointing a run at a
particular build. Every process the server starts inherits it, agents and
terminals included, so packages never set it: they pass `coreBin` (or
`--core-bin`), and a Cogpit an agent runs from source uses its own build.

Packages take the binary from `core-dist/<platform>-<arch>/`: a release
downloads the `core` job's per-target builds there, and
`bun run build:core --release --stage` puts this machine's build there for a
local package. electron-builder copies it into `resources/bin/` outside the
asar (`extraResources`), and `build/requireCore.mjs` fails a package that
lacks it. The macOS updater and `electron:update` refuse a new bundle without
an executable core (`validateUpdate` in `scripts/lib/localUpdate.ts`).

The repository's `NOTICE` travels with every binary package of the core,
because the JPEG encoder in `core-screen` carries the Independent JPEG
Group's attribution term: `resources/NOTICE` in the desktop app (afterPack
refuses a package without it), `dist/NOTICE` in npm `cogpit` (its package
contract test checks it), and `/usr/share/licenses/<package>/NOTICE` in both
AUR packages.

## The sidecar

`crates/cogpit-core` is the binary; `crates/core-protocol` is the contract both
sides read.

1. TS spawns the binary with `windowsHide` and writes one JSON line to its
   stdin: `{"secret": …, "config": {"dataDir": …}}` (`BootMessage`, with
   `AppConfig`; tests and the dev server's screen switch add
   `"screenBackend": "fake"`). Neither the secret nor the config goes through argv or the
   environment, where other local processes can read them.
2. Core binds `127.0.0.1:0` and prints one line to stdout:
   `{"port": …, "version": …, "protocol": 1}`. A protocol mismatch makes TS
   refuse the binary and ask for `bun run build:core`.
3. Every request must carry `x-cogpit-core-secret`; anything else gets 401.
   `x-cogpit-principal` names the caller TS authorized, for core's logs only.
4. TS keeps core's stdin open. When it closes, because TS stopped it or died,
   core finishes open requests for up to two seconds and exits. This works the
   same on Windows, where there is no parent-death signal. Core ignores Ctrl+C:
   a terminal sends it to the whole process group, and TS decides when core
   stops.

Core always serves `GET /v1/health` and the transport self-test routes under
`/v1/diag/` (HTTP echo, drain, WebSocket echo). The TS forwarder and relay are
tested against those on the real binary. Logs go to stderr, which TS prints
with a `[cogpit-core]` prefix; `COGPIT_CORE_LOG` sets the filter (default
`warn`).

## Supervisor (`server/core/`)

One process-wide supervisor, like `processRegistry`. Every composition takes a
lease with `startCore()`: `createServerComposition` (Electron's worker, the
standalone server, the npm launcher, test fixtures) and both Vite dev plugins.
The first lease starts core and the last release stops it, closing stdin and
killing it two seconds later if it is still there.

The binary is, in order: `COGPIT_CORE_BIN`; the shell's packaged path
(`AppServerEnvironment.coreBin`); the newest of `target/{debug,release}` in the
Cargo workspace above the server code (or under `CARGO_TARGET_DIR`). Server
code runs from the source tree, electron-vite's `out/main` and the npm bundle,
so the workspace is found by walking up from the module rather than by a fixed
relative path. No binary is a startup error that says how to build one; there
is no TypeScript fallback.

After boot it health-checks core. If core exits unexpectedly it restarts with
backoff (200 ms doubling to 10 s, reset after 30 s of stable running).
Forwarded requests wait up to ten seconds for a restart, then answer 503.

## Forwarding

- `forwardToCore(req, res, corePath)` sends the request to `corePath` with the
  client's query string. Express and Vite strip a route's mount prefix from
  `req.url`, so the query comes from `req.originalUrl`. Bodies stream both
  ways, keeping the body's framing (a chunked body stays chunked on any
  method; a request without one sends none). Hop-by-hop headers, cookies, `authorization` and any client-sent core
  headers are dropped; the secret and principal are added. Requests reuse
  kept-alive connections to core, and core sets `TCP_NODELAY` on each.
- `bodySizeLimit` applies to every request that carries a body, whatever the
  method, and counts the body as it is piped to core. A declared length
  over the limit is refused before forwarding. A chunked body that grows past
  it gets the limit's own 413 while core has not answered yet (upload routes
  read the whole body first); if core has already started streaming a
  response, the limit cuts the connection instead of throwing.
- That cut, and the core request the forwarder abandons after it or after the
  client leaves, close in stages (`closeInStages`): a FIN first, then destroy
  once the peer has closed its side or after 2 s. `destroy()` with unread data
  pending is a TCP reset, and macOS loopback can lose one sent right after our
  own writes to a peer with nothing left to send, which then waits forever:
  the client for the rest of its response, core for the rest of the body.
  While it abandons a request the forwarder also reads and drops what core
  still sends, because core only looks for the end of a request while it can
  write.
- `relayToCore(ws, req, corePath)` relays a WebSocket TS has already accepted
  and authorized, frame for frame, with text and binary preserved. Frames sent
  before core connects are buffered (4 MiB at most). Core's close code reaches
  the client; `relay.close(code, reason)` lets TS close the client with its own
  code, such as 1008 when `PtyAuthorizationController` revokes a session.
  Optional hooks run on every frame in flight: `toCore` may rewrite or drop a
  client frame (buffered frames included), and `toClient` may drop a core
  frame. A hook that throws closes the client with 1011.

`attachSocketTransports(httpServer, { fallback })` (`server/socketTransports.ts`)
is the one upgrade handler: hub proxy, `/__pty`, `/__browser`, then the
fallback (Vite's HMR proxy in the composition; nothing in the Vite plugin,
where Vite's own listener answers HMR).

## Adding a route

1. Write the handler in the feature crate it belongs to, or start a crate
   under `crates/` that exposes `pub fn router(state) -> axum::Router` with
   its own state type, built from `core_protocol::AppConfig`. It owns no auth.
2. A new crate mounts with one line in `crates/cogpit-core/src/routes/mod.rs`,
   under `/v1/<area>`.
3. On the TS side the route keeps its id in `server/api-routes.ts`; its
   handler becomes a call to `forwardToCore` (`relayToCore` for a WebSocket).
4. Delete the TypeScript implementation and its tests in the same change. Test
   the route in its crate (`crates/<crate>/tests/`) and keep one TS test that
   goes through the forward on the real binary (see
   `server/__tests__/routes/core-files.test.ts`).
5. Add it to the "Ported routes" table below.

## Ported routes

| Route ids | Core crate, mount | Notes |
| --- | --- | --- |
| `local-file`, `file-content`, `project-files` (and `/tree`), `project-file`, `git-status`, `git-diff` | `crates/core-files`, `/v1/files` | Shell out to `git`. Node's `path` rules (posix and win32), `realpath` shape and `localeCompare` order are reproduced so responses match the old TS routes byte for byte. `server/lib/gitProject.ts` (`resolveGitProject`, `runGit`) stays in TS for the GitHub and Cloudflare plugins, PR review and `projectRoot.ts`; the core has its own copy in `crates/core-files/src/git.rs`, an accepted duplication until those callers port. On macOS, when `git` on PATH is the Xcode shim `/usr/bin/git` (about 6 ms per run spent finding the developer directory), core asks `xcrun --find git` once and runs that git directly. Each request does its filesystem work in one trip to the blocking pool; media ranges up to 1 MiB are read whole, longer ones stream. JSON and text over 1 KiB gzip in core (zlib-rs, level 6, the same bytes Bun's `zlib.gzip` writes), since TS pipes forwarded responses through untouched. |
| `/__pty` (WebSocket) | `crates/core-pty`, `/v1/pty/ws` | `/__pty` still ends at TS. `server/pty-socket.ts` relays each connection with `relayToCore`, checks `PtyAuthorizationController`'s authorizer on every frame both ways (plus a 5 s recheck, closing with 1008), and turns a `spawn` naming an agent's sign-in into a plain `command`/`args`/`env` spawn built by `agentSignInLaunch`. |

Known differences from the TS routes:

- File listings always sort with the root collation, which is what Bun's
  `localeCompare` uses. The desktop app runs the TS server on Node (Electron's
  utility process), whose `localeCompare` followed the system language, so a
  desktop user with a tailored locale (Swedish, Danish, Czech, …) sees file
  listings in a slightly different order than before the port.
- A `project-file` save body that `JSON.parse` accepts but serde_json does not
  gets 500 "Unable to access project file", where TS answered 400 or saved
  the file: a number that overflows to Infinity, an escaped lone surrogate or
  invalid UTF-8 bytes (TS saved them as U+FFFD), JSON nested deeper than 128
  levels. The app's editor never sends these.

`core-pty` runs processes on `portable-pty` on Unix (the shell leads its own
session with the PTY as its controlling terminal) and on ConPTY directly on
Windows, where `cmd.exe` needs its `/c` line verbatim. Killing a terminal, and
stopping the core (stdin closed), ends each running shell the way the TS server
did: SIGHUP on Unix, `taskkill /T /F` on Windows, which ends the shell's tree by
parent and spares a program whose launcher already exited (an editor opened
with `code .`). A job object holds each Windows terminal's processes only as
the backstop for a core that dies without stopping them.

One thread (`pty-io`) reads and writes every terminal, non-blocking. A blocking
reader thread per terminal contends in the kernel on macOS: eight terminals
printing at once cost five times the CPU of one thread reading all eight.
Output goes to clients as it is read while a terminal is quiet, so an echo or
a redraw is never held back. Once a terminal has sent 4 KiB or 8 frames within
3 ms, its output is batched, each batch sent at 64 KiB or 3 ms after it began.
Each frame is serialized once, on the connection that sends it first. Windows
pipes have no readiness to wait on, so there a thread per terminal reads the
output and hands it to `pty-io`, and another writes the input.

The Windows module (`backend/windows.rs`) is the workspace's one exception to
`unsafe_code = "forbid"`; every unsafe block states its invariant, and a test
keeps unsafe code out of every other file.

## Screen (`core-screen`)

Screen control lives in core from the start; there was no TypeScript version.
`/v1/screen` serves status, permissions, screenshots, input, clipboard and
waking a display over HTTP and a viewer's stream over a WebSocket. The TS server forwards and relays
to it after deciding access and the sharing mode, which core never sees.

- **Backends** (`src/backend/`): one per way of reaching a desktop, behind a
  blocking `Backend` trait the crate calls from its own threads. Linux picks
  `wlr` on a wlroots compositor, else the desktop `portal` on Wayland, else
  `x11`; macOS and Windows have their own. When the core inherits no desktop
  session (a system service), `backend/session.rs` looks for the user's in
  their runtime directory and `/tmp/.X11-unix`. Selection runs on first use and
  again while nothing is available. `fake` (two synthetic displays that record
  input) is chosen only by the boot config; tests read what it recorded at
  `/fake/events`, end its captures as a person would with `/fake/stop` and
  switch its displays off to save power with `/fake/sleep` (both take
  `?display=` for one display). Those routes exist only in a core the fake
  runs in.
- **X11** (`backend/x11/`, `x11rb` over the X socket): RandR 1.5 monitors,
  frames through MIT-SHM `GetImage` (plain `GetImage` without it) woken by
  DAMAGE, the pointer drawn in from XFixes, input through XTest, text the
  active layout lacks typed by giving an unused keycode its keysym until the
  backend closes, and the `CLIPBOARD` selection. Waking forces DPMS on (where
  the server has DPMS and it is enabled) and resets the screen saver, for the
  whole X screen. A server that leaves a
  request unanswered for 10 seconds counts as lost rather than blocking. `crates/core-screen/scripts/x11-container-test.sh`
  runs its tests (`tests/x11.rs`, ignored by default) against Xvfb in a
  container, once with and once without MIT-SHM and DAMAGE.
- **wlr** (`backend/wlr/`, `wayland-client` on its pure-Rust backend) for
  Hyprland, Sway and river: `ext-image-copy-capture` frames, else
  `wlr-screencopy`; one virtual pointer over the whole layout and a virtual
  keyboard, with a throwaway keymap for text; `ext-data-control`, else
  `wlr-data-control`, for the clipboard. A compositor without these
  protocols (GNOME, KDE) makes it step aside for `portal`. On Hyprland it
  reads `ecosystem:enforce_permissions` over its IPC socket to explain a
  refused capture. A first frame missing for a second, or no buffer format
  offered (Sway), makes it ask `wlr-output-power-management` whether the
  output is off: then captures answer `SCREEN_DISPLAY_ASLEEP`. Waking sets
  the output on and waits for the compositor's confirmation (`power.rs`).
  An idle daemon switches a display off once and again only after the
  person was active and idle once more, so the backend switches a display it
  woke back off once no capture of it ran for 60 s, on `release` and on
  `shutdown`, unless `ext-idle-notify-v1` saw the person act since the wake;
  without that protocol it leaves it on.
- **portal** (`backend/portal/`, `ashpd` and `zbus` over the session bus) for
  GNOME and KDE: a RemoteDesktop session with ScreenCast streams for input,
  and the Screenshot portal for frames, a few a second, cropped to the shared
  monitor. Display positions come from the ScreenCast streams; `xdg-output`
  over the compositor's Wayland socket matches each stream to one output to
  find its crop, and capture is refused when that match cannot be confirmed.
  The first approval needs a person at the machine. Its restore token in
  `<dataDir>/screen/` brings the session back on its own after a restart only
  while the permission store still holds it and the shared monitors are still
  there; an explicit permission request passes the token to the portal, which
  may show its dialog. After the desktop's own stop, captures open then end
  with `SCREEN_STOPPED`, and the next capture, screenshot, input or clipboard
  request answers it once (the clipboard only where the desktop offers one):
  that report turns sharing off on the server when nobody was watching. The
  stop is then cleared, and sharing going off (`/release`) forgets it too, so
  sharing turned back on restores from the token without a dialog. A
  permission request clears it without a report; status leaves it. Until then no screenshot is taken and nothing restores. A core
  that stops normally closes the session first, and takes down a dialog its
  start still shows; a killed core cannot. It cannot wake a display
  (`SCREEN_UNSUPPORTED`): the portals have no call for it, and GNOME's
  `DisplayConfig` power mode is Mutter's private interface.
- **macOS** (`backend/macos/`, the `objc2` crates): one ScreenCaptureKit stream
  per display, with ScreenCaptureKit opened with `dlopen` so the core still
  starts on macOS 12.0–12.2, where screen control is unavailable (it needs
  12.3), plus `CGEvent` input from a HID event source, the pasteboard, and
  Screen Recording and Accessibility checks. Stopping sharing from the menu
  bar answers `SCREEN_STOPPED`; with Accessibility granted, input on a locked
  screen answers `SCREEN_LOCKED`. Displays come from the online list, so a
  sleeping one stays listed; its captures answer `SCREEN_DISPLAY_ASLEEP`
  (`CGDisplayIsAsleep`). Waking declares the person active
  (`IOPMAssertionDeclareUserActivity`, IOKit), and the assertion is released
  on `release` and `shutdown`.
- **Windows** (`backend/windows/`, `windows-sys` only): DXGI desktop
  duplication with the pointer drawn in, GDI `BitBlt` when duplication is
  unavailable, `SendInput` by scan code over the virtual desktop,
  per-monitor-v2 DPI awareness, and the Win32 clipboard. The secure desktop
  answers `SCREEN_LOCKED`; a service in session 0 is refused. Waking sends a
  relative mouse move of no distance, which wakes every monitor; Windows
  cannot say when they are back.
- **Captures** (`src/pipeline/capture.rs`): one thread per display, shared by
  every stream and screenshot watching it, stopped once the last leaves.
  Viewers see only the latest frame; each encodes it at its own size
  (`fast_image_resize`, then `jpeg-encoder`) and sends it only while fewer than
  two frames await its ack, at most `fps` a second. An idle screen sends
  nothing. A screenshot waits for a look at the screen that began after it
  arrived, so joining a running capture never returns a frame from before an
  action the caller just took. When the person ends a capture from the system's own control
  (`ScreenError::Stopped`), every capture ends at once and none reopens for
  the viewers it had: their screenshots answer and their streams close with
  `SCREEN_STOPPED` (409), and the TS server turns sharing off.
- **Releasing**: the TS server posts `/release` on every turn to off (`scope:
  "all"`) and from control to view (`"input"`), in order, and holds every
  later screen request until it is answered. At once, `input` stops running
  input between steps (a pause too) and drops what is queued, over HTTP and on
  every stream; an HTTP request it cut short answers 503 saying part of it may
  have run. `all` also ends every stream and capture. What is left runs on the
  release worker, a thread started with the core, one release at a time; a
  release it cannot finish (a panic) leaves nothing able to open on the
  desktop (503) until a later `all` finishes. Once the requests' work admitted
  before the release that may open something on the desktop (resolving a
  display, a capture, the clipboard, a live status) is done, every key and
  button any source holds goes up (including what HTTP input left down between
  requests), and with `all` the backend's `release` hook runs. wlr's puts
  back the displays it woke, macOS's releases its activity assertion. The portal's
  ends the sessions and screenshot demand that came before it and waits for
  their close, drops its kept layout and forgets a reported stop, so the next
  request restores from the token. A session taken out of use is kept until
  the portal confirms its close, by answering it or by having no such session
  (on a broken connection, closing the connection ends it, and only then loses
  the backend): none starts beside it (a request waits for a close under way,
  then gets 503, the previous session is still closing), and a refused start
  closes it again. The answer waits for the worker at most 0.9 s; work
  admitted after the release that needs the backend waits until it is done, so
  a new session never races the old one's close, and work admitted before that
  gets there after is refused with 503. It never probes for a backend.
- **Waking**: `POST /wake {display?}` resolves the display (primary by
  default) and calls `Backend::wake`, which returns once the platform
  confirms or after about 2 s, then makes that display's failing capture try
  again at once rather than after its back-off, so an open stream shows it
  again. It runs behind the release gate like input, but under the sharing
  ticket: it types nothing, so only sharing going off refuses it. A backend
  that cannot wake (the default) answers 501 `SCREEN_UNSUPPORTED` with what
  the person can do instead.
- **Status** starts nothing: it lists `Backend::known_displays` (the
  portal's kept layout, empty without a session) unless asked for
  `/status?live=1`, which lists the displays as requests find them and may
  restore the portal's session. The TS server asks for `live` only while
  sharing is on.
- **Stopping**: when the core's stdin closes, the crate stops input and
  every stream, lets go of what input holds (giving that 300 ms), closes
  every capture for good, calls the backend's `shutdown` hook once and
  probes nothing after. It waits for no request. The portal closes its
  session there and refuses every call after; wlr puts back the displays it
  woke (within 400 ms) and macOS releases its activity assertion.
- **Input**: callers send primitives (`move`, `button`, `scroll`, `key`,
  `text`) and composites (`click`, `drag`, `press`) the crate expands, with
  coordinates normalized to the display. Keys are W3C `code` names, mapped per
  platform in `src/keys/`. `text` runs in steps of at most 32 characters, so
  a release lands between them. A stream that closes lets go of keys and
  buttons it still holds.
- **Static Linux core**: the released Linux core is a static musl binary, so
  Linux backends use pure-Rust protocol crates only; nothing links or dlopens
  libX11, libwayland, libpipewire or any other C library.
- Only `src/backend/<platform>/` modules may use unsafe code
  (`tests/unsafe_scope.rs`).

## Not ported in stage A

| What | Why |
| --- | --- |
| Transcript parsing | The renderer parses transcripts itself and cogpit-memory copies that code. A Rust parser on the server would be a second one. Stage B candidate: one Rust parser compiled to WASM for the renderer and native for the server and CLI. |
| Agent runtimes, orchestration dispatcher, stream bus, session CLI | They share in-process state with the dispatcher and its queues, and port with it. |
| Driving Claude | `@anthropic-ai/claude-agent-sdk` exists only for TypeScript. |
| `files-watch` | It is the live transcript stream, built on the stream bus and edition authorization. |
| Auth, the hub proxy, the session catalog | Stage B, once stage A has proven the sidecar. |
| The React UI | It stays React. |

## Building and testing

- `bun run build:core` builds the debug binary; `dev`, `electron:dev`,
  `electron:preview`, `test` and `serve` run it first, and cargo makes repeat
  builds nearly free. `--release` builds the release binary, and
  `--release --stage` also copies it to `core-dist/<platform>-<arch>/` for
  packaging (`electron:package`, `electron:update` do this).
- The Rust gates: `cargo fmt --all --check`,
  `cargo clippy --all-targets -- -D warnings` and `cargo test`. CI runs them in
  a separate Linux job (and `cargo test` on one Windows shard), and builds the
  core before the Vitest suites on Linux and Windows. The Linux job also lints
  `core-screen` for `aarch64-apple-darwin` and `x86_64-pc-windows-msvc`, whose
  backends compile only for those targets.
- `server/__tests__/core/` tests the supervisor, forwarder and relay against
  the real binary; route tests in `server/__tests__/routes/` go through it too.
- `check:public-clone` shares this checkout's `CARGO_TARGET_DIR` with its
  temporary worktree.
- A release builds the core per target in `release.yml`'s `core` job: macOS
  arm64 and x64 (both on Apple silicon), Linux x64 and arm64 (static musl, so
  any glibc works) and Windows x64. The desktop builds and the npm package
  take them from there. CI caches each build under a hash of the Rust sources
  (`.github/actions/core-binary`), so a commit that changes no Rust restores
  them instead of compiling.
