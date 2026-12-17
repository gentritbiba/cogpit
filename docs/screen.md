# Screen

See a computer's screen and use its mouse and keyboard from Cogpit: in the
Screen panel by hand, and from agents through `cogpit-session screen`. It works
on Linux, macOS and Windows, on this computer and on any device registered with
the hub. Nothing else needs installing: no VNC or remote-desktop server.

## Turning it on

Screen sharing is off until the computer's administrator turns it on, in
**Settings → Sharing → Screen sharing**:

| Choice | What it allows |
|---|---|
| Off | Nobody can see or use this computer's screen through Cogpit. |
| View only | You, and agents you start, can see the screen, from this computer or your other devices. |
| View and control | They can also move the mouse, click, scroll and type. |

The setting belongs to each computer and changes only there: in Cogpit on that
computer, or in a browser signed in to it directly. Cogpit gives agents and the
hub no way to change it. A hub that shows another device can see that device's
setting but not change it, and the iOS app, which signs in with a token, cannot
change it either. The Screen panel for that computer offers the same choice
while sharing is off.

The setting is consent, not a sandbox. Anything that can run commands on that
computer, agents and hub admins included, can still get around it, and programs
that already run as you could capture the screen and send input without
Cogpit.

**Who can use it.** In the personal edition, the owner. Where Cogpit signs in
accounts, only administrators: everyone else sees "Only the administrator can
use this screen" and gets neither the panel's picture nor the banner.

## The Screen panel

Open **Screen** from the workspace rail, next to Browser. It shows the screen
of the machine the window is on: this computer, or the device you switched to.

- **Display.** With more than one display, pick which one to show. The choice is
  remembered per machine.
- **Fit or 1:1.** Fit scales the screen into the panel. 1:1 shows one screen
  pixel per pixel of yours and scrolls. Cogpit asks the other computer for
  frames no larger than the panel can show, so a small panel costs less.
- **Full screen** fills your display with the panel. While the screen has
  control there, Cogpit asks the browser to keep Escape for the other
  computer. Chromium-based browsers and the desktop app normally agree: then
  hold Escape to leave full screen. Elsewhere, Escape leaves full screen
  instead of reaching the screen.
- **View and Control.** The panel opens in View, which only shows the screen.
  Control appears when the computer allows control. In Control:
  - pointer moves, clicks (left, middle, right, back, forward), drags and the
    wheel go to the screen;
  - click the screen to give it the keyboard. Every key goes to the other
    computer by its position (`KeyboardEvent.code`), including Escape and
    the shortcuts Cogpit or your browser would otherwise take. A key with no
    position, as some on-screen keyboards send, types its character instead.
    **Shift+Esc** gives the keyboard back; so does clicking outside the
    screen. Keys and buttons still held are released when the screen loses
    the keyboard;
  - **Send keys** (keyboard icon) sends the combinations your own computer
    keeps for itself: Ctrl+Alt+Delete, Super/Windows/Command, Alt+Tab,
    Command+Tab, Command+Space, Alt+F4, Ctrl+W/T/N and Print Screen;
  - pasting while the screen has the keyboard types the pasted text on the
    other computer, whatever its keyboard layout, up to 100,000 characters at a
    time;
  - **Copy the screen's clipboard** puts the other computer's clipboard text on
    yours, where the platform offers its clipboard.
- **Who is on the screen.** A row under the toolbar lists everyone watching or
  controlling it right now: people with the panel open (and the device they came
  from), and anything that took a screenshot, woke a display, sent input or used
  the clipboard in the last 30 seconds: an agent by its session's title, any other caller by
  the device, user or computer it came from.
- **What the agent did.** An agent's latest action on the screen shows as a
  caption over the picture for a few seconds.

When there is nothing to show, the panel says why and what to do:

| State | What to do |
|---|---|
| Sharing is off | On that computer: choose View only or View and control. Elsewhere: turn it on at that computer. |
| Permission needed | The panel gives that computer's own explanation. Ask for it (the system prompt appears on that computer); the panel notices the grant by itself, except on Hyprland (below). On a Mac, Open System Settings opens the right pane when your browser runs on that Mac. |
| This screen can't be shared | The reason comes from the computer, for example a desktop without screen-copy support, or Cogpit running outside your desktop session. The panel checks again by itself. |
| This machine needs an update | The device runs a Cogpit from before Screen. Update it. |
| Lost the connection | Cogpit keeps retrying; Try again retries at once. |
| The display is asleep | The display is switched off to save power. **Wake display** turns it on and connects again (see below). |

### Waking a display

A display switched off to save power shows nothing. **Wake display** in the
panel, or `cogpit-session screen wake` for agents, turns it on. It only turns
the screen on: nothing is clicked or typed, so View only allows it, and anyone
who may watch the screen can do it. It counts as watching the screen, and the
panel's caption says "Woke the display".

How it is turned on, and when it goes off again, depends on the computer:

- **Hyprland, Sway and other wlroots desktops**: Cogpit switches the display on
  itself. A desktop that turns displays off when idle would not turn it off
  again until someone used the computer and it went idle once more, so Cogpit
  turns it back off once nothing has shown it for a minute, or when sharing
  turns off, unless someone used the computer meanwhile. On a desktop that
  cannot tell Cogpit about that, it stays on.
- **X11**: the display is woken and the screen saver reset; the desktop's own
  timeouts turn it off again later.
- **macOS and Windows**: Cogpit reports activity, as a person would, which
  wakes the display; it sleeps again on its own schedule.
- **GNOME and KDE**: Cogpit cannot wake the display there; a wake answers that
  it is not supported.

## Agents

Agents use the screen through `cogpit-session screen`: `status`, `shot`,
`wake`, `click`, `move`, `drag`, `scroll`, `type`, `key` and `clipboard`, with
`--device NAME` for a hub device. `shot` saves a screenshot on the agent's
machine and prints its path and size; coordinates for the other commands are
pixels of that screenshot. Agents follow the same setting as people: nothing
while it is off, screenshots and waking a display only in View only. The Cogpit agent skill's
`references/screen.md` has the details.

## When someone is on your screen

Whenever anyone watches or controls this computer's screen, Cogpit says so:

- **Every Cogpit window** shows a banner in the bottom-left corner: "Your
  screen is being controlled by … and watched by …", with **Stop**. It always
  speaks for this computer, whichever machine the window shows.
- **The desktop app** says so even with no window open:
  - macOS and Windows: a small always-on-top bar at the top of the main
    display, with Stop. It never takes the keyboard from the app being used.
  - Linux: a tray icon whose menu names who is on the screen and has
    **Stop screen sharing**, plus a notification when it starts and when
    watching turns into control. (Wayland has no always-on-top windows, and a
    tiling desktop would tile one into your layout.)

**Stop** turns screen sharing off and closes every viewer at once, people and
agents alike. Stopping it with the system's own control, the macOS menu bar or
GNOME's sharing indicator, does the same: at once while someone watches,
otherwise at the next action by a person or an agent. Panels watching then say
"Sharing was stopped on …" and do not reconnect. Turn it back on in Settings
when you want it again; on GNOME that needs no new approval.

## Platforms and permissions

### Linux

Cogpit picks how to capture and drive the desktop it finds.

**Hyprland, Sway, river and other wlroots desktops.** No permission needed;
the picture includes the pointer.

- Hyprland with `ecosystem:enforce_permissions` on asks on its own screen
  before Cogpit may copy it. Answer the prompt there, or allow Cogpit in
  `hyprland.conf` with the `permission = …, screencopy, allow` line the panel
  shows. Hyprland tells Cogpit only by sending a picture, so after allowing it
  choose **Ask for screen capture** again. A Hyprland rule that blocks virtual
  keyboards silently mutes Cogpit's keys.
- A display switched off to save power cannot be shown until it wakes; the
  panel says so and offers **Wake display** (see Waking a display).
- Cogpit reads the keyboard layout when it first uses the screen. After
  switching layouts, restart Cogpit.

**GNOME, KDE and other desktops with the remote desktop portal.** Tested on
GNOME; KDE not yet.

- Someone at the computer approves once. Choose **Ask for screen capture** in
  the panel; then, on that computer, in GNOME's Remote Desktop dialog: turn on
  **Allow Remote Interaction**, select the screen to share (with several
  monitors none is selected), keep **Remember This Selection** ticked and press
  **Share**. Then choose **Allow** in "Allow Apps to Take Screenshots?".
- GNOME keeps the approval across Cogpit restarts and logging out and in.
  Cogpit asks again when the screens changed since, or the desktop no longer
  has the approval.
- GNOME remembers a Deny in the screenshot dialog as well. To undo it, run this
  on that computer, then ask for permission again:
  ```
  gdbus call --session --dest org.freedesktop.impl.portal.PermissionStore --object-path /org/freedesktop/impl/portal/PermissionStore --method org.freedesktop.impl.portal.PermissionStore.DeletePermission screenshot screenshot ''
  ```
- The picture is a few frames a second and has no pointer.
- Monitors set to different scales cannot be shown; the panel says so.
- Characters the computer's keyboard layout cannot type (`é` or `✓` on a US
  layout) are dropped, in typed and pasted text alike.
- GNOME shows its sharing indicator while Cogpit uses the screen; stopping it
  there turns screen sharing off (see above).

**X11.** No permission needed.

Cogpit reaches the desktop of the user it runs as. Started from the desktop
(the app, or `npx cogpit` in a terminal) it uses that session; run as a service
under your own user, it finds your desktop while you are logged in to it.
Under another user, or on a server without a desktop, the panel says "Cogpit
runs outside your desktop session".

### macOS

Needs macOS 12.3 or later, and two permissions:

- **Screen Recording** ("Screen & System Audio Recording" from macOS 15) to see
  the screen, and **Accessibility** to use the mouse and keyboard.
- **Ask for Screen Recording** (or Accessibility) in the panel shows macOS's
  prompt the first time only. After that, turn Cogpit on in System Settings →
  Privacy & Security; **Open System Settings** in the panel goes there when
  your browser runs on that Mac. After allowing Screen Recording, restart
  Cogpit. Accessibility works at once.
- Local updates keep privacy grants when signed with the same identity. See
  [local signing](development.md). Ad-hoc releases have a different identity
  per build. When switching identities, a switch can stay on for the old app.
  Remove that entry, add the installed Cogpit again and restart it.
- macOS 15 and later ask again for Screen Recording from time to time.
- Started through the npm launcher, the permissions belong to the terminal app
  that launched it, not to Cogpit; the panel names it.
- While the Mac is locked, the screen cannot be used.
- Recent macOS versions may ask whether Cogpit may paste when you copy the
  screen's clipboard.

#### Handing a desktop task to Skydive

An admin with **View and control** can send instructions to the local
Skydive launcher in ChatGPT for Mac. Set up Skydive in ChatGPT first and
grant Cogpit Accessibility. Skydive has its own screen and input permissions.
The bridge reads the English launcher through Accessibility and directs
Return to Skydive's process. It leaves the clipboard alone. It only talks to a
Skydive that macOS confirms is signed by OpenAI, and reports `unknown` when it
can't read the launcher.

```sh
cogpit-session skydive status
cogpit-session skydive "Open Calculator and multiply 123 by 45"
cogpit-session skydive wait --timeout 60
```

If the launcher is closed or hidden, you can supply your configured shortcut
with the message, for example `--shortcut ctrl+option+space`. The shortcut
is global. Only use one you know opens Skydive: its modifiers, then one key.
Cogpit presses it only when the launcher is confirmed closed or hidden. Existing drafts and active
tasks block a new submission. A `working` reply means Skydive started.
When it returns to `ready`, check what actually happened in the target app.
If confirmation fails, inspect Skydive before sending anything again.
If the empty launcher cannot focus Instructions, quit Skydive and reopen it.

Skydive runs independently after submission. Its tasks carry no id, so Cogpit
can't tell an agent's task from one a person started and doesn't stop them:
use Skydive's own Stop. Ending screen sharing prevents further commands.

### Windows

No permission prompt. Windows keeps a few things from any app that is not
running as the system:

- The secure desktop (the UAC prompt, the lock screen and the Ctrl+Alt+Delete
  screen) can be neither seen nor used; meanwhile the panel says the screen is
  locked.
- Input to a window running as administrator is silently dropped unless Cogpit
  also runs as administrator.
- Cogpit running as a Windows service sees no desktop. Run it in your session:
  the app, or `npx cogpit`.

In some Remote Desktop sessions, with basic display drivers, or when several
apps already capture the screen, Cogpit falls back to a slower capture of up to
20 frames a second.

## How it works

```
Screen panel (src/components/ScreenPanel)      cogpit-session screen (agents)
   │ /__screen WebSocket, /api/screen/*                  │ /api/session-cli
   ▼                                                     ▼
server/screen: setting, access, presence, agent activity, Stop, relay
   │ loopback
   ▼
cogpit-core (crates/core-screen): capture, scale, JPEG, input, per-platform backends
```

- The panel's socket is `/__screen`, or `/hub/<device>/__screen` for a device,
  through the hub's proxy like the Browser panel's `/__browser`. It shares that
  panel's framing (`shared/frames.ts`: a big-endian header length, a JSON
  header, the JPEG), and the viewer acknowledges each frame once decoded, so
  the core never has more than two in flight and a slow connection gets fewer
  frames rather than a backlog. A screen that does not change sends nothing.
- Pointer positions travel as fractions of the display (0 to 1), so they do not
  depend on the size the panel shows the screen at; keys travel by `code`
  name, and text as text.
- Who is on the screen comes from the computer's `GET /api/screen/events`
  stream and from `state` messages on the socket. The banner always reads this
  computer's stream; the desktop app hears the same state from its server
  process and answers Stop over the same channel.
- Devices advertise Screen with `screenApi` in `/api/hello`.

## Not included

Video codecs (H.264, WebRTC), smoother video with the pointer on portal
desktops, the secure desktop on Windows, audio, file transfer, one view across
several displays, and connecting with standard RDP or VNC clients.
