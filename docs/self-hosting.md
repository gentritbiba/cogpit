# Self-hosting Cogpit

How to run Cogpit on a machine you are not sitting at, reach it from a browser or a phone,
and not get owned doing it.

If you just want the desktop app on your laptop, you do not need any of this. Download it
from [Releases](https://github.com/gentritbiba/cogpit/releases) and open it.

---

## What you need first

Cogpit drives the Claude Code, Codex, GitHub Copilot and Google Antigravity CLIs. It does not replace them and
it has no models of its own.

- At least one supported CLI installed and logged in on the machine that will run Cogpit:
  [Claude Code](https://docs.anthropic.com/en/docs/claude-code),
  [Codex](https://github.com/openai/codex),
  [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli), or
  [Google Antigravity CLI](https://antigravity.google/docs/cli/install).
- [Bun](https://bun.sh) and the [Rust toolchain](https://rustup.rs) if you are running from source.
- No API keys. Cogpit uses whatever login those CLIs already have.

The agents run on the box running Cogpit. Nothing is sent to a server of mine, because there
isn't one.

---

## The three ways to run it

| | What it is | Use when |
|---|---|---|
| Desktop app | Electron, macOS / Linux / Windows | You are at the machine |
| `bun run dev` | Vite dev server | You are hacking on Cogpit itself |
| `cogpit-server` | Headless, no Electron | The machine has no display, or you want it always on |

Only the third one needs this page.

---

## Headless server

```bash
git clone https://github.com/gentritbiba/cogpit.git
cd cogpit
bun install
bun run build
bun run build:core --release

# Loopback only. Safe default, not reachable from the network.
bun server/standalone.ts
```

It prints the `host:port` it bound. Default is `127.0.0.1:19384`.

### Reachable from your network

It refuses to bind a non-loopback address without a password. That is deliberate.

```bash
COGPIT_HOST=0.0.0.0 \
COGPIT_NETWORK_PASSWORD='a genuinely long passphrase' \
bun server/standalone.ts
```

The password is read from the environment and never written to disk. Minimum 16 characters,
enforced. It is stored as a versioned scrypt hash using the OWASP profile.

If you would rather not put a secret in the environment directly, use a file. This works with
systemd `LoadCredential`:

```bash
COGPIT_NETWORK_PASSWORD_FILE=/run/credentials/cogpit/password bun server/standalone.ts
```

### Starting a session in a folder

**Browse folders** in the project switcher lists the server's folders and can make a new one,
so a remote user can start a session somewhere that is not a project yet. It starts in the
projects root: the home directory of the account Cogpit runs as, unless `projectsRoot` in
`config.local.json` or `COGPIT_PROJECTS_ROOT` names another absolute path (the environment
wins). Anyone who may start a session may browse and make folders.

Scripts use the same API: `GET /api/folders?path=<absolute>` lists a folder's subfolders (no
`path` lists the projects root), and `POST /api/folders` with `{"parent", "name"}` makes one
folder. A session asked to start in a folder that does not exist is refused with a 400 that
names the folder.

---

## Remote browser access needs HTTPS

This is the part people trip on, so it is worth being blunt about.

Cogpit keeps a browser session in a host-only, `HttpOnly`, `Secure`, `SameSite=Strict` cookie.
A `Secure` cookie cannot be issued over plaintext HTTP. **So a plain `http://192.168.x.x:19384`
URL cannot log you in from a browser, by design.**

Put a TLS terminator in front of the loopback listener and open the HTTPS origin instead.

```caddyfile
cogpit.example.com {
    reverse_proxy 127.0.0.1:19384
}
```

```nginx
location / {
    proxy_pass http://127.0.0.1:19384;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;              # SSE will not stream without this
}
```

Two things to get right:

1. **Your proxy must send a forwarding header.** Either `Forwarded` or `X-Forwarded-For`. The
   standard Caddy and nginx proxy presets already do. Proxied traffic is then treated as
   remote and has to authenticate normally. If you strip every forwarding header *and* rewrite
   `Host` to `localhost`, the proxy hop becomes indistinguishable from a local client, and
   local clients skip auth.
2. **Turn off proxy buffering.** Cogpit streams sessions over SSE. Buffered output means the
   timeline sits still and then arrives in a lump.

A displayed `http://` LAN address stays usable for authenticated Cogpit hub and device
traffic. Do not open it as a browser login URL.

---

## Session sharing

Sharing hands one session to one other person. The guest opens `/shared/<sessionId>`, types a
passphrase, and gets that session and nothing else: the live transcript, sending messages,
answering the agent's questions, approving or denying its tool permission requests, and
stopping or interrupting a turn. No project list, no other sessions, no configuration, no file
browser, no terminal, none of the open-in-editor or reveal-in-folder handoffs. Every guest
request is matched against an allowlist that denies by default, so a route added to Cogpit
later is closed to guests until someone deliberately opens it.

**The passphrase is equivalent to a shell on the host.** A guest can approve tool permission
requests, and approving one runs whatever the agent asked to run. Treat it exactly as you
treat the network password — narrower in scope, not smaller in consequence. Give it to someone
you would let type into that session over your shoulder, and send it through a different
channel than the link.

Turn sharing on from the session's menu (click its title above the conversation), under
**Share session…**. Cogpit generates a four-word
passphrase and shows it once; after that the popover masks it, because only a scrypt hash is
kept, in `shares.local.json` beside your config at mode 0600. Lose it and you regenerate rather
than look it up. Every shared session has its own passphrase, and it is unrelated to the
network password: a guest cannot log in at `/` with it, and someone holding two share links
reaches two sessions and no more.

Network access has to be on before a session can be shared, and the guest needs the same HTTPS
origin you do. Share login sets a `Secure` cookie, so a plain `http://192.168.x.x:19384` link
answers `426 Upgrade Required` and says to use the tunnel. Send guests the HTTPS URL from your
reverse proxy or tunnel, not the LAN address Cogpit prints. Login attempts are rate limited,
and a wrong passphrase and a session that was never shared return the same 401, so the endpoint
cannot be used to discover which sessions are shared.

A shared session shows a share button beside its title for as long as the share exists. To
revoke, open that button and press **Stop sharing**, or open
**Configuration → Network**, where every shared session is listed with when it was shared, when
it was last opened, and how many guests are connected — revoke one row, or revoke all. Either
way the guest's live stream closes immediately rather than at their next click.
**Regenerate** rotates the passphrase and disconnects everyone currently connected. Shares also
end on their own when the session is deleted or when you point Cogpit at a different projects
directory, and turning network access off disconnects every guest while keeping the records, so
turning it back on does not silently re-admit anyone.

Claude Code and Codex sessions can be shared. A session on a hub device is shared from that
device, and its link points at the device's own address, because shares are not proxied through
the hub. Register the device by its HTTPS address, or the guest cannot sign in.

What sharing does not do yet: Cogpit rejects Copilot sessions, and a guest sees
the main transcript but not sub-agent transcripts, and the panel says so rather than sitting
empty. At most eight guests can hold one session at a time, and a guest login expires after
30 minutes idle or 8 hours absolute, is never remembered, and does not
survive a server restart, though the share record does.

---

## Environment variables

Every one of these is read by the server. Edition packages document their own.

| Variable | Default | What it does |
|---|---|---|
| `COGPIT_HOST` | `127.0.0.1` | Bind address. Non-loopback requires a password. |
| `COGPIT_PORT` | `19384` | Bind port. |
| `COGPIT_DATA_DIR` | `~/.config/cogpit` | Where config lives. |
| `COGPIT_EDITION` | `personal` | Selects an installed edition package. Standalone server only; wins over the config file. |
| `COGPIT_NETWORK_PASSWORD` | none | Network password. Minimum 16 chars. Never written to disk. |
| `COGPIT_NETWORK_PASSWORD_FILE` | none | Read the password from a file instead. |
| `COGPIT_DEVICE_NAME` | hostname | Label shown in the multi-device switcher. |
| `COGPIT_PROJECTS_ROOT` | home of the account Cogpit runs as | Absolute path where [Browse folders](#starting-a-session-in-a-folder) starts. Wins over `projectsRoot` in the config file. |
| `COGPIT_STREAM_PARTIAL` | on | Set `0`, `false`, `off` or `no` to disable token-level streaming. Completed session updates still arrive. |
| `COGPIT_NTFY_TOPIC` | none | ntfy topic for phone push. Push is off until set. |
| `COGPIT_NTFY_URL` | `https://ntfy.sh` | ntfy base URL. Self-hosted works. |
| `COGPIT_NTFY_TOKEN` | none | Sent as `Authorization: Bearer` for protected topics. |
| `COGPIT_TELEMETRY` | on | `0`, `false`, `off` or `no` turns off anonymous [usage data](telemetry.md). `1` lets a development build send it. `DO_NOT_TRACK=1` also turns it off. |
| `COGPIT_PUBLIC_URL` | none | Reachable Cogpit base URL. Without it, pushes carry no click target instead of a dead `127.0.0.1` link. |

Env changes to the ntfy settings take effect without a restart.

---

## systemd unit

```ini
[Unit]
Description=Cogpit
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=you
WorkingDirectory=/opt/cogpit
Environment=COGPIT_HOST=127.0.0.1
Environment=COGPIT_DEVICE_NAME=build-box
LoadCredential=password:/etc/cogpit/password
Environment=COGPIT_NETWORK_PASSWORD_FILE=%d/password
ExecStart=/usr/local/bin/bun server/standalone.ts
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Binding loopback and letting Caddy terminate TLS in front is the arrangement I would pick.

Run from a checkout like this, the server finds the core that `bun run build:core --release`
built. The AUR `cogpit-server` package installs the core outside any checkout, so its unit
starts `server/standalone.ts --core-bin /opt/cogpit-server/bin/cogpit-core`. Keep that flag
if you override `ExecStart`, or the server stops at startup with "cogpit-core binary was not
found".

[Screen control](screen.md) reaches the desktop of the user the unit runs as. A unit has no
`WAYLAND_DISPLAY` or `DISPLAY`, so Cogpit looks for that user's session itself: its Wayland
socket and session bus under `/run/user/<uid>`, and X11 displays in `/tmp/.X11-unix`. While
`you` is logged in to a desktop on this machine, its screen can be shared once a person there
turns sharing on in Settings → Sharing → Screen sharing; sharing stays off until then. Without a desktop
session for that user, the Screen panel says "Cogpit runs outside your desktop session".

---

## Phone push

Push only fires when nobody is at the desktop: no window open, screen locked or suspended, or
120 seconds with no keyboard or mouse input anywhere on the machine. That is system idle, not
window focus, so it will not go off while you are typing in another app.

Create `~/.cogpit/push.json` and `chmod 600` it. **The topic is a bearer secret. Anyone who
knows it can read every notification you get.**

```json
{ "topic": "some-long-unguessable-string", "publicUrl": "https://cogpit.example.com" }
```

Pick a topic like a password, not like a username. On a public ntfy server the topic is the
only thing standing between your session titles and the internet, so either make it long and
random or self-host ntfy.

---

## Multi-device hub

Register other machines and drive them from one window. Your browser only ever talks to the
hub, which reverse-proxies to each device, so there is nothing to configure per origin.

A device is addable if it runs either the desktop app with Network Access enabled, or
`cogpit-server`. Add one under **Devices → Add device** with its `host:port`, or
`https://host:port` if it sits behind a TLS proxy. A live probe tells you whether it is
reachable, needs a password, has network access disabled, or is running an older version.

`⌘⇧1` to `⌘⇧9` jump between devices, `⌘⇧0` cycles. Actions that only make sense on the
machine you are physically at, like open-in-editor and reveal-in-folder, are hidden while a
remote device is selected. The exception is open-in-editor with **Configuration → Open files
in Cogpit** enabled: files then open in Cogpit's own file workspace, which reads them through
the hub proxy.

A device registered under a tunnel or proxy address is reached directly whenever both computers
are on the same network. The hub asks the device, over the registered HTTPS address, where it
listens and for the certificate it made at this start, then uses TLS on Cogpit's usual port and
accepts only that certificate. There is nothing to set up: the device needs network access
turned on and its port reachable on that network. A server running on Bun, as the Arch package
does, keeps using the registered address. When the direct route stops working, or the hub moves
to another network, requests go through the registered address again.

---

## Ports and discovery

Unless Network Access pins 19384, the packaged app reuses the port its last launch bound
(19383 at first), taking any free port when that one is busy. The window's origin, and with
it the browser storage holding session names, depends on that port. It writes the bound port
to `~/.cogpit/port` on start and removes it on exit.

Anything integrating with a running Cogpit should resolve the port in this order:

1. `$COGPIT_PORT`
2. `~/.cogpit/port`
3. `19384`

---

## Security, stated plainly

What is actually there:

- Refuses to bind a non-loopback address without a password.
- Minimum 16 character password, versioned scrypt hash on the OWASP profile.
- Auth rate limited to 5 attempts per minute per client.
- Browser sessions expire after 30 minutes idle or 8 hours absolute, whichever comes first.
  On a server with accounts, "Remember me" on the sign-in form makes that 30 days idle or 90
  days absolute for that browser.
- Changing the password or disabling network access revokes every existing session.
- Password never written to disk when supplied by environment or credential file.
- [Session shares](#session-sharing) are per-session credentials, hashed the same way, and a
  guest reaches one session and nothing else — but a guest can approve tool calls, so a share
  passphrase is host code execution.
- No account. It talks to localhost, to your CLIs, to your ntfy topic if you configured one,
  and to `telemetry.cogpit.dev` for anonymous [usage data](telemetry.md), which never includes
  prompts, code, paths or your IP address. `COGPIT_TELEMETRY=0` turns it off. Connecting
  Google or Slack without an app of your own goes through Cogpit's sign-in service at
  `auth.cogpit.dev` ([Connections](connections.md#google-sign-in)); `COGPIT_SIGNIN_SERVICE_URL`
  points it at your own copy.

What is not there:

- **No security audit and no pentest.** This is one person's threat model.
- **No sandboxing of the agent.** Cogpit surfaces the CLI's own approval prompts and lets you
  pick a restrictive access profile, but it cannot sandbox what the CLI itself cannot. If
  isolation matters, run the agent in a container or a VM and use Cogpit to watch it.
- Credentials created by older releases that do not meet the current minimum must be reset
  from the local app.

**Do not expose this directly to the internet.** Put it behind Tailscale, a WireGuard tunnel,
or a Cloudflare tunnel with access control, and assume it is the weakest service on that
network. The bar it is built to is "reachable on my LAN," not "reachable from anywhere."

---

## Troubleshooting

**It exits immediately with a message about authentication.**
You set a non-loopback `COGPIT_HOST` without a password. Set `COGPIT_NETWORK_PASSWORD`, or
`COGPIT_NETWORK_PASSWORD_FILE`, or bind `127.0.0.1`.

**The login page loads over HTTP but the password never sticks.**
Expected. The session cookie is `Secure` and cannot be set over plaintext. Put TLS in front.

**The timeline freezes and then jumps.**
Proxy buffering. Set `proxy_buffering off` in nginx. Caddy does not buffer by default.

**Local requests are being asked for a password.**
Your proxy is not sending `Forwarded` or `X-Forwarded-For`, or something upstream rewrote the
`Host`. Add the standard proxy headers.

**Sessions started in a terminal do not show up.**
Cogpit reads the session files the CLIs write. Confirm the CLI on that machine is writing to
the home directory of the user running Cogpit.

**Push never arrives.**
`topic` must be set, and it is off until it is. Check `~/.cogpit/push.json` is valid JSON.
Remember push is suppressed entirely while you are active at the desktop.

---

Something wrong or missing here? [Open an issue](https://github.com/gentritbiba/cogpit/issues).
