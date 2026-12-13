# A computer's screen

`cogpit-session screen` sees a computer's screen and drives its mouse and
keyboard: this computer, or a registered device with `--device NAME`. Use it for
desktop apps a browser cannot reach. For web pages, use the
[Browser](browser.md) instead.

## Rules

- A person turns sharing on, at that computer, in Settings → Screen sharing:
  `off`, `view` (screenshots and waking a display) or `control`. Never change it, and never ask
  a tool to; when a command says sharing is off or view only, ask the user.
- Never act on a screen a person is using unless they asked you to. People at
  the computer see a banner naming your session by its title while you watch or
  act, and can press Stop, which turns sharing off.
- They can also stop it with the system's own control (the macOS menu bar,
  GNOME's sharing indicator). Once Cogpit hears of that (at once while someone
  is watching), sharing turns off and commands fail with "sharing is off" or
  "stopped screen sharing from the system". Stop using the screen and tell the
  user; never try to turn it back on.
- Only an admin of that computer may use its screen.

## Look, then act

```bash
cogpit-session screen status                  # mode, displays, permissions, who is present
cogpit-session screen shot                    # prints { path, width, height, display }
```

Open `path` (an image on this computer, under `~/.cogpit/screen/shots/`, pruned
after a day) to see the screen. X and Y in every command are **pixels of that
screenshot**: the display scaled to fit 1568 px on its long edge. A shot taken with
`--max N` needs the same `--max N` on the commands that act on it, and one taken
with `--display ID` the same `--display ID`. Take a new shot after acting to see the result.

```bash
cogpit-session screen click 640 400           # --right, --middle, --double
cogpit-session screen move 640 400
cogpit-session screen drag 100 100 600 400
cogpit-session screen scroll 640 400 --dy 5   # notches, + is down/right; --dx for sideways
cogpit-session screen type "héllo ✓"           # any text, whatever the keyboard layout
cogpit-session screen key ctrl+l              # chords joined with +; several keys in a row: key tab tab enter
cogpit-session screen clipboard               # read; clipboard set "text" replaces it
```

Keys: `ctrl`, `shift`, `alt`/`option`, `cmd`/`super`/`win`/`meta`, `enter`, `esc`,
`tab`, `space`, `backspace`, `delete`, arrows (`up`…), `home`, `end`, `pageup`,
`f1`–`f24`, letters, digits, punctuation, or any `KeyboardEvent.code` (`KeyA`,
`BracketLeft`, `AudioVolumeUp`). Use `cmd` on macOS where others use `ctrl`.

## A display that is asleep

When a screenshot says the display is switched off to save power, wake it and
take the shot again:

```bash
cogpit-session screen wake                    # the primary display; --display ID for another, --device NAME
```

Waking only turns the display on: it clicks and types nothing, so it works in
view only, and the person at that computer sees it as you watching their screen.
Where the desktop cannot turn displays on (KDE, some GNOME versions) it fails
with "not supported"; tell the user.

## GNOME

- Before the first use, a person must choose "Ask for …" in Cogpit's Screen
  panel and approve the system's dialog on that computer's screen. Until then
  commands fail with a permission message; ask the user.
- The view is a series of screenshots, a few per second, with no pointer drawn.
  Take a fresh shot after acting instead of looking for the pointer.

## Another computer

Add `--device NAME` (see `cogpit-session devices`). The screenshot comes back to
this computer; the device decides the mode and shows its own banner naming your
session.

## Errors

| Message says | Meaning |
| --- | --- |
| sharing is off | Ask the user to turn it on at that computer. |
| view only | Screenshots and `wake` work; input and the clipboard do not. |
| switched off to save power | The display is asleep: run `cogpit-session screen wake` (the message gives the exact command), then take a new shot. |
| stopped screen sharing from the system | The person ended it with the OS's own control; sharing is off until they turn it on again. Tell the user; do not try to turn it back on. |
| turned off or to view only before … the input ran | Sharing changed while your input waited or ran. The message says whether any of it was typed; when some may have been, take a screenshot before trying again rather than repeating it blindly. |
| previous screen sharing session is still closing | The desktop has not yet confirmed closing its last session; wait a few seconds and try again. |
| could not finish ending the last screen sharing session | Ask the user to turn sharing off and on again at that computer. |
| only an admin | Your account may not use that computer's screen; ask the user. |
| runs a Cogpit without screen control | The device needs a newer Cogpit. |
| permission | The OS has not allowed capture or input (macOS: Screen Recording and Accessibility for Cogpit). A person must grant it. |
| outside your desktop session | Cogpit runs as a user with no desktop session on that computer. It shares the screen of the user it runs as, while they are logged in to a desktop there. |
| unavailable | `status` gives the reason, such as a desktop without screen-copy support. |

The mode is consent, not a sandbox: it does not stop code already running on that
computer, so stay within what the user asked for.
