//! The X11 backend against a real X server, read back by an X client of the
//! test's own. They need `$DISPLAY` to be a server with nothing else on it
//! and two RandR monitors, `left` and `right`, 640x800 each, side by side;
//! `scripts/x11-container-test.sh` starts Xvfb like that in a container and
//! runs them. Never point them at a desktop you use: they type into it.
#![cfg(target_os = "linux")]

mod common;

use std::io::Write as _;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use core_screen::backend::{Backend, BackendContext, Selected, select};
use core_screen::input::{Action, Button, InputEvent};
use core_screen::keys::Key;
use core_screen::{CaptureOptions, DisplayInfo, Frame};
use serde_json::json;
use x11rb::connection::{Connection, RequestConnection as _};
use x11rb::protocol::Event;
use x11rb::protocol::dpms::{self, ConnectionExt as _};
use x11rb::protocol::screensaver::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{
    BUTTON_PRESS_EVENT, ChangeWindowAttributesAux, ConnectionExt as _, CreateWindowAux, EventMask,
    InputFocus, KEY_PRESS_EVENT, KEY_RELEASE_EVENT, Mapping, ScreenSaver, Window, WindowClass,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::{COPY_DEPTH_FROM_PARENT, COPY_FROM_PARENT, CURRENT_TIME};

const WAIT: Duration = Duration::from_secs(5);
const BLUE: u32 = 0x33_66_cc;
const ORANGE: u32 = 0xe0_80_20;

/// One test at a time: they share the server, its pointer and its focus.
fn exclusive() -> MutexGuard<'static, ()> {
    static SERVER: Mutex<()> = Mutex::new(());
    SERVER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn backend() -> (Arc<dyn Backend>, tempfile::TempDir) {
    let data = tempfile::tempdir().unwrap();
    match select(Some("x11"), &BackendContext::new(data.path())) {
        Selected::Ready { backend, .. } => (backend, data),
        Selected::Unavailable { reason, .. } => panic!("no X11 backend: {reason}"),
    }
}

fn connect() -> (RustConnection, Window) {
    let (connection, screen) = x11rb::connect(None).expect("no X server on $DISPLAY");
    let root = connection.setup().roots[screen].root;
    (connection, root)
}

fn rgb(color: u32) -> [u8; 3] {
    let [_, red, green, blue] = color.to_be_bytes();
    [red, green, blue]
}

/// Fills the root window, the whole screen with nothing mapped, with `color`.
fn paint(color: u32) {
    let (connection, root) = connect();
    connection
        .change_window_attributes(
            root,
            &ChangeWindowAttributesAux::new().background_pixel(color),
        )
        .unwrap();
    connection.clear_area(false, root, 0, 0, 0, 0).unwrap();
    connection.get_input_focus().unwrap().reply().unwrap();
}

fn move_to(backend: &dyn Backend, display: &str, x: f64, y: f64) {
    backend.inject(display, &InputEvent::Move { x, y }).unwrap();
}

fn display<'a>(displays: &'a [DisplayInfo], id: &str) -> &'a DisplayInfo {
    displays
        .iter()
        .find(|display| display.id == id)
        .unwrap_or_else(|| panic!("no display {id} in {displays:?}"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Seen {
    Motion { x: i16, y: i16 },
    Button { press: bool, button: u8 },
    Key { press: bool, keysym: u32 },
}

/// The keysym a key event means under the map it arrived with.
struct KeyMap {
    min: u8,
    per_keycode: usize,
    keysyms: Vec<u32>,
}

impl KeyMap {
    fn fetch(connection: &RustConnection) -> Self {
        let setup = connection.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = connection
            .get_keyboard_mapping(min, max - min + 1)
            .unwrap()
            .reply()
            .unwrap();
        Self {
            min,
            per_keycode: usize::from(reply.keysyms_per_keycode),
            keysyms: reply.keysyms,
        }
    }

    /// The keysym under `state`'s Shift and Caps Lock, as Xlib reads it for
    /// the first layout.
    /// Keycodes with no keysym, which the backend borrows for text.
    fn free(&self) -> usize {
        self.keysyms
            .chunks(self.per_keycode)
            .filter(|syms| syms.iter().all(|&sym| sym == 0))
            .count()
    }

    fn keysym(&self, keycode: u8, state: u16) -> u32 {
        let at = usize::from(keycode - self.min) * self.per_keycode;
        let levels = &self.keysyms[at..at + self.per_keycode];
        let (lower, upper) = (levels[0], levels.get(1).copied().unwrap_or(0));
        let letter =
            upper != 0 && upper != lower && char::from_u32(lower).is_some_and(char::is_lowercase);
        let shifted = state & 1 != 0;
        let locked = state & 2 != 0 && letter;
        if (shifted ^ locked) && upper != 0 {
            upper
        } else {
            lower
        }
    }
}

/// An input-only window over the whole screen with the keyboard focus,
/// recording what reaches it. Like any X client it reads a key with the
/// keyboard map current when the key arrived, which is what the backend's
/// temporary remapping relies on.
struct Observer {
    connection: Arc<RustConnection>,
    window: Window,
    seen: Arc<Mutex<Vec<Seen>>>,
    thread: Option<JoinHandle<()>>,
}

impl Observer {
    fn new() -> Self {
        Self::reading_after(Duration::ZERO)
    }

    /// One that starts reading its events only after `delay`, like a busy
    /// application.
    fn reading_after(delay: Duration) -> Self {
        let (connection, root) = connect();
        let connection = Arc::new(connection);
        let screen = &connection.setup().roots[0];
        let window = connection.generate_id().unwrap();
        let events = EventMask::KEY_PRESS
            | EventMask::KEY_RELEASE
            | EventMask::BUTTON_PRESS
            | EventMask::BUTTON_RELEASE
            | EventMask::POINTER_MOTION
            | EventMask::STRUCTURE_NOTIFY;
        connection
            .create_window(
                COPY_DEPTH_FROM_PARENT,
                window,
                root,
                0,
                0,
                screen.width_in_pixels,
                screen.height_in_pixels,
                0,
                WindowClass::INPUT_ONLY,
                COPY_FROM_PARENT,
                &CreateWindowAux::new()
                    .override_redirect(1)
                    .event_mask(events),
            )
            .unwrap();
        connection.map_window(window).unwrap();
        connection
            .set_input_focus(InputFocus::PARENT, window, CURRENT_TIME)
            .unwrap();
        let mut map = KeyMap::fetch(&connection);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let thread = {
            let (connection, seen) = (connection.clone(), seen.clone());
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                while let Ok(event) = connection.wait_for_event() {
                    let record = match event {
                        Event::MotionNotify(event) => Seen::Motion {
                            x: event.root_x,
                            y: event.root_y,
                        },
                        Event::ButtonPress(event) | Event::ButtonRelease(event) => Seen::Button {
                            press: event.response_type & 0x7f == BUTTON_PRESS_EVENT,
                            button: event.detail,
                        },
                        Event::KeyPress(event) | Event::KeyRelease(event) => Seen::Key {
                            press: event.response_type & 0x7f == KEY_PRESS_EVENT,
                            keysym: map.keysym(event.detail, u16::from(event.state)),
                        },
                        Event::MappingNotify(event) if event.request == Mapping::KEYBOARD => {
                            map = KeyMap::fetch(&connection);
                            continue;
                        }
                        Event::DestroyNotify(event) if event.window == window => return,
                        _ => continue,
                    };
                    seen.lock().unwrap().push(record);
                }
            })
        };
        connection.get_input_focus().unwrap().reply().unwrap();
        Self {
            connection,
            window,
            seen,
            thread: Some(thread),
        }
    }

    /// Waits until what arrived satisfies `done`, and returns it.
    fn until(&self, done: impl Fn(&[Seen]) -> bool) -> Vec<Seen> {
        let deadline = Instant::now() + WAIT;
        loop {
            let seen = self.seen.lock().unwrap().clone();
            if done(&seen) {
                return seen;
            }
            assert!(Instant::now() < deadline, "timed out; saw {seen:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn clear(&self) {
        self.seen.lock().unwrap().clear();
    }

    fn buttons(&self, count: usize) -> Vec<(bool, u8)> {
        let only = |seen: &[Seen]| -> Vec<(bool, u8)> {
            seen.iter()
                .filter_map(|seen| match *seen {
                    Seen::Button { press, button } => Some((press, button)),
                    _ => None,
                })
                .collect()
        };
        only(&self.until(|seen| only(seen).len() >= count))
    }

    /// The keysyms of the next `count` key presses.
    fn presses(&self, count: usize) -> Vec<u32> {
        let only = |seen: &[Seen]| -> Vec<u32> {
            seen.iter()
                .filter_map(|seen| match *seen {
                    Seen::Key {
                        press: true,
                        keysym,
                    } => Some(keysym),
                    _ => None,
                })
                .collect()
        };
        only(&self.until(|seen| only(seen).len() >= count))
    }

    /// The keysyms of the next `count` keys pressed that are not modifiers.
    fn typed(&self, count: usize) -> Vec<u32> {
        let only = |seen: &[Seen]| -> Vec<u32> {
            seen.iter()
                .filter_map(|seen| match *seen {
                    Seen::Key {
                        press: true,
                        keysym,
                    } if !(0xffe1..=0xffee).contains(&keysym) => Some(keysym),
                    _ => None,
                })
                .collect()
        };
        only(&self.until(|seen| only(seen).len() >= count))
    }

    /// The modifier and layout state, as key events carry it.
    fn state(&self) -> u16 {
        let root = self.connection.setup().roots[0].root;
        u16::from(
            self.connection
                .query_pointer(root)
                .unwrap()
                .reply()
                .unwrap()
                .mask,
        )
    }

    /// Presses or lets go of a key as another program (the person) would.
    fn press(&self, keycode: u8, down: bool) {
        let kind = if down {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        let root = self.connection.setup().roots[0].root;
        self.connection
            .xtest_fake_input(kind, keycode, CURRENT_TIME, root, 0, 0, 0)
            .unwrap()
            .check()
            .unwrap();
    }

    fn pointer(&self) -> (i16, i16) {
        let root = self.connection.setup().roots[0].root;
        let reply = self
            .connection
            .query_pointer(root)
            .unwrap()
            .reply()
            .unwrap();
        (reply.root_x, reply.root_y)
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        let _ = self.connection.destroy_window(self.window);
        let _ = self.connection.flush();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn frame(capture: &mut dyn core_screen::backend::Capture) -> Frame {
    capture
        .next_frame(WAIT)
        .unwrap()
        .expect("no frame within the wait")
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn reports_the_randr_monitors() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let status = backend.status();
    assert!(status.available, "{status:?}");
    assert!(status.clipboard);
    let displays = backend.displays().unwrap();
    assert_eq!(displays.len(), 2, "{displays:?}");
    let left = display(&displays, "left");
    let right = display(&displays, "right");
    assert_eq!((left.x, left.y, left.width, left.height), (0, 0, 640, 800));
    assert_eq!(
        (right.x, right.y, right.width, right.height),
        (640, 0, 640, 800)
    );
    assert_eq!(displays.iter().filter(|display| display.primary).count(), 1);
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn captures_a_monitor_and_then_only_changes() {
    let _server = exclusive();
    let (backend, _data) = backend();
    paint(BLUE);
    let mut capture = backend
        .open_capture("right", &CaptureOptions { cursor: false })
        .unwrap();
    let first = frame(capture.as_mut());
    assert_eq!((first.width, first.height), (640, 800));
    assert_eq!(first.rgb_at(320, 400), rgb(BLUE));
    assert_eq!(first.rgb_at(639, 799), rgb(BLUE));

    assert!(
        capture
            .next_frame(Duration::from_millis(400))
            .unwrap()
            .is_none(),
        "an unchanged screen gave a frame"
    );

    paint(ORANGE);
    assert_eq!(frame(capture.as_mut()).rgb_at(10, 10), rgb(ORANGE));
}

/// Gives the `right` monitor a new geometry (RandR replaces a monitor only
/// by deleting and adding it).
fn set_right(geometry: &str) {
    for arguments in [
        &["--delmonitor", "right"][..],
        &["--setmonitor", "right", geometry, "none"],
    ] {
        let status = Command::new("xrandr").args(arguments).status().unwrap();
        assert!(status.success(), "xrandr {arguments:?}");
    }
}

/// Puts `right` back as the container script set it up.
struct RightMonitor;

impl Drop for RightMonitor {
    fn drop(&mut self) {
        set_right("640/169x800/211+640+0");
    }
}

/// The next frame `capture` gives that `wanted` accepts.
fn frame_where(
    capture: &mut dyn core_screen::backend::Capture,
    wanted: impl Fn(&Frame) -> bool,
) -> Frame {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(frame) = capture.next_frame(Duration::from_millis(250)).unwrap()
            && wanted(&frame)
        {
            return frame;
        }
        assert!(Instant::now() < deadline, "no such frame within the wait");
    }
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn follows_a_monitor_resized_while_capturing() {
    let _server = exclusive();
    let (backend, _data) = backend();
    paint(BLUE);
    let mut capture = backend
        .open_capture("right", &CaptureOptions { cursor: false })
        .unwrap();
    assert_eq!(frame(capture.as_mut()).width, 640);
    let _restore = RightMonitor;

    set_right("320/85x400/106+640+0");
    let smaller = frame_where(capture.as_mut(), |frame| frame.width != 640);
    assert_eq!((smaller.width, smaller.height), (320, 400));
    assert_eq!(smaller.rgb_at(160, 200), rgb(BLUE));

    set_right("640/169x800/211+640+0");
    let restored = frame_where(capture.as_mut(), |frame| frame.width == 640);
    assert_eq!(restored.height, 800);
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn draws_the_pointer_into_frames() {
    let _server = exclusive();
    let (backend, _data) = backend();
    paint(BLUE);
    move_to(backend.as_ref(), "right", 0.5, 0.5);
    let mut capture = backend
        .open_capture("right", &CaptureOptions { cursor: true })
        .unwrap();
    let frame = frame(capture.as_mut());
    let near = (300..340)
        .flat_map(|x| (380..420).map(move |y| (x, y)))
        .filter(|&(x, y)| frame.rgb_at(x, y) != rgb(BLUE))
        .count();
    assert!(
        near > 10,
        "no pointer drawn near the middle ({near} pixels)"
    );
    assert_eq!(frame.rgb_at(20, 20), rgb(BLUE));
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn moves_clicks_and_scrolls_on_the_right_monitor() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let observer = Observer::new();
    move_to(backend.as_ref(), "right", 0.25, 0.5);
    observer.until(|seen| seen.contains(&Seen::Motion { x: 800, y: 400 }));
    assert_eq!(observer.pointer(), (800, 400));
    move_to(backend.as_ref(), "left", 1.0, 1.0);
    assert_eq!(observer.pointer(), (639, 799));

    for button in [
        Button::Left,
        Button::Right,
        Button::Middle,
        Button::Back,
        Button::Forward,
    ] {
        for action in [Action::Down, Action::Up] {
            backend
                .inject("left", &InputEvent::Button { button, action })
                .unwrap();
        }
    }
    for (dx, dy) in [(0, 2), (0, -1), (1, 0), (-1, 0)] {
        backend
            .inject("left", &InputEvent::Scroll { dx, dy })
            .unwrap();
    }
    let pairs = |buttons: &[u8]| -> Vec<(bool, u8)> {
        buttons
            .iter()
            .flat_map(|&button| [(true, button), (false, button)])
            .collect()
    };
    assert_eq!(observer.buttons(20), pairs(&[1, 3, 2, 8, 9, 5, 5, 4, 7, 6]));
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn presses_keys_by_their_code() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let observer = Observer::new();
    let key = |code, action| {
        backend
            .inject("left", &InputEvent::Key { code, action })
            .unwrap();
    };
    for code in [Key::KeyA, Key::Digit1, Key::Enter, Key::F5, Key::ArrowLeft] {
        key(code, Action::Down);
        key(code, Action::Up);
    }
    key(Key::ShiftLeft, Action::Down);
    key(Key::KeyB, Action::Down);
    key(Key::KeyB, Action::Up);
    key(Key::ShiftLeft, Action::Up);
    assert_eq!(
        observer.presses(7),
        [0x61, 0x31, 0xff0d, 0xffc2, 0xff51, 0xffe1, 0x42]
    );
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn types_text_a_slow_application_still_reads_right() {
    let _server = exclusive();
    let (connection, _) = connect();
    let before = KeyMap::fetch(&connection).keysyms;
    let (backend, _data) = backend();
    let observer = Observer::reading_after(Duration::from_millis(1500));
    backend
        .inject(
            "left",
            &InputEvent::Text {
                text: "Héllo ✓ ü€\n".into(),
            },
        )
        .unwrap();
    assert_eq!(
        observer.typed(11),
        [
            0x48, 0xe9, 0x6c, 0x6c, 0x6f, 0x20, 0x100_2713, 0x20, 0xfc, 0x100_20ac, 0xff0d
        ]
    );
    drop(backend);
    assert_eq!(
        KeyMap::fetch(&connection).keysyms,
        before,
        "closing the backend gives borrowed keycodes back"
    );
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn types_more_new_characters_than_free_keycodes() {
    let _server = exclusive();
    let (connection, _) = connect();
    let before = KeyMap::fetch(&connection);
    let text: String = ('一'..).take(before.free() + 10).collect();
    let (backend, _data) = backend();
    let observer = Observer::reading_after(Duration::from_secs(1));
    backend
        .inject("left", &InputEvent::Text { text: text.clone() })
        .unwrap();
    let wanted: Vec<u32> = text.chars().map(|c| 0x0100_0000 + u32::from(c)).collect();
    assert_eq!(observer.typed(wanted.len()), wanted);
    drop(backend);
    assert_eq!(KeyMap::fetch(&connection).keysyms, before.keysyms);
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn stops_typing_when_the_person_presses_a_modifier_midway() {
    let _server = exclusive();
    let (connection, _) = connect();
    let free = KeyMap::fetch(&connection).free();
    let (backend, _data) = backend();
    let observer = Observer::new();
    // More new characters than free keycodes: typing pauses before it reuses one.
    let text: String = ('一'..).take(free + 5).collect();
    let typing = {
        let backend = backend.clone();
        std::thread::spawn(move || backend.inject("left", &InputEvent::Text { text }))
    };
    std::thread::sleep(Duration::from_millis(1200));
    let control = 29 + 8;
    observer.press(control, true);
    let typed = typing.join().unwrap();
    observer.press(control, false);
    assert!(
        typed
            .as_ref()
            .is_err_and(|error| error.to_string().contains("modifier")),
        "{typed:?}"
    );
    let is_control = |seen: &Seen, press| {
        *seen
            == Seen::Key {
                press,
                keysym: 0xffe3,
            }
    };
    let seen = observer.until(|seen| seen.iter().any(|seen| is_control(seen, false)));
    let pressed = seen.iter().position(|seen| is_control(seen, true)).unwrap();
    assert!(
        seen[pressed..].iter().all(|seen| !matches!(
            seen,
            Seen::Key { press: true, keysym } if !(0xffe1..=0xffee).contains(keysym)
        )),
        "a character arrived after the person pressed Control: {seen:?}"
    );
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn refuses_text_while_the_person_holds_a_modifier() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let observer = Observer::new();
    let shift = 42 + 8;
    observer.press(shift, true);
    let refused = backend.inject("left", &InputEvent::Text { text: "b1".into() });
    assert!(
        refused
            .as_ref()
            .is_err_and(|error| error.to_string().contains("modifier")),
        "{refused:?}"
    );
    assert_eq!(observer.state() & 1, 1, "their Shift is still down");
    observer.press(shift, false);
    assert_eq!(observer.state() & 1, 0);
    std::thread::sleep(Duration::from_millis(200));
    let seen = observer.until(|_| true);
    assert!(
        seen.iter().all(|seen| match *seen {
            Seen::Key { keysym, .. } => keysym == 0xffe1,
            _ => true,
        }),
        "Cogpit typed nothing: {seen:?}"
    );
    assert_eq!(seen.len(), 2, "only the person's own press and release");
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn typing_ignores_caps_lock_and_keeps_held_keys() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let observer = Observer::new();
    let key = |code, action| {
        backend
            .inject("left", &InputEvent::Key { code, action })
            .unwrap();
    };
    key(Key::CapsLock, Action::Down);
    key(Key::CapsLock, Action::Up);
    key(Key::ShiftLeft, Action::Down);
    assert_eq!(observer.state() & 3, 3, "Shift held and Caps Lock on");

    backend
        .inject("left", &InputEvent::Text { text: "aB1".into() })
        .unwrap();
    assert_eq!(observer.typed(3), [0x61, 0x42, 0x31]);
    assert_eq!(observer.state() & 3, 3, "Shift and Caps Lock are back");

    key(Key::ShiftLeft, Action::Up);
    key(Key::CapsLock, Action::Down);
    key(Key::CapsLock, Action::Up);
    assert_eq!(observer.state() & 3, 0);
}

/// What `xclip -o` reads from the clipboard, as `target`.
fn paste(target: &str) -> Vec<u8> {
    let output = Command::new("xclip")
        .args(["-selection", "clipboard", "-o", "-t", target])
        .output()
        .expect("xclip");
    assert!(output.status.success(), "xclip -o failed");
    output.stdout
}

/// Puts `text` on the clipboard as xclip, which stays behind to serve it.
fn copy(text: &str) {
    let mut child = Command::new("xclip")
        .args(["-selection", "clipboard", "-i", "-t", "UTF8_STRING"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("xclip");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
    assert!(child.wait().unwrap().success(), "xclip -i failed");
    // xclip takes the selection from the background copy it forks, a moment
    // after the command returns.
    let deadline = Instant::now() + WAIT;
    while paste("UTF8_STRING") != text.as_bytes() {
        assert!(Instant::now() < deadline, "xclip never took the clipboard");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn shares_the_clipboard_with_other_clients() {
    let _server = exclusive();
    let (backend, _data) = backend();

    backend.clipboard_set("héllo from cogpit ✓").unwrap();
    assert_eq!(paste("UTF8_STRING"), "héllo from cogpit ✓".as_bytes());
    backend.clipboard_set("héllo").unwrap();
    assert_eq!(paste("STRING"), b"h\xe9llo");
    let large = "cogpit ✓ ".repeat(70_000);
    backend.clipboard_set(&large).unwrap();
    assert_eq!(paste("UTF8_STRING"), large.as_bytes());

    copy("from xclip ✓");
    assert_eq!(
        backend.clipboard_get().unwrap().as_deref(),
        Some("from xclip ✓")
    );
    copy(&large);
    assert_eq!(
        backend.clipboard_get().unwrap().as_deref(),
        Some(large.as_str())
    );
}

fn saver(connection: &RustConnection, root: Window) -> u8 {
    connection
        .screensaver_query_info(root)
        .unwrap()
        .reply()
        .unwrap()
        .state
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn wakes_the_screen_from_its_saver_and_dpms() {
    let _server = exclusive();
    let (backend, _data) = backend();
    let (connection, root) = connect();
    connection
        .force_screen_saver(ScreenSaver::ACTIVE)
        .unwrap()
        .check()
        .unwrap();
    assert_eq!(saver(&connection, root), u8::from(screensaver::State::ON));
    backend.wake("right").unwrap();
    assert_eq!(saver(&connection, root), u8::from(screensaver::State::OFF));

    let has_dpms = connection
        .extension_information(dpms::X11_EXTENSION_NAME)
        .unwrap()
        .is_some();
    eprintln!("DPMS: {has_dpms}");
    if has_dpms {
        connection.dpms_enable().unwrap().check().unwrap();
        connection
            .dpms_force_level(dpms::DPMSMode::OFF)
            .unwrap()
            .check()
            .unwrap();
        let level = || connection.dpms_info().unwrap().reply().unwrap().power_level;
        assert_eq!(level(), dpms::DPMSMode::OFF);
        backend.wake("left").unwrap();
        assert_eq!(level(), dpms::DPMSMode::ON);
    }
    assert!(matches!(
        backend.wake("middle"),
        Err(core_screen::ScreenError::DisplayNotFound(_))
    ));
}

#[test]
#[ignore = "needs the X server scripts/x11-container-test.sh starts"]
fn serves_status_screenshots_and_input_over_http() {
    let _server = exclusive();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(over_http());
}

async fn over_http() {
    let (state, _data) = common::state("x11");
    let observer = Observer::new();
    paint(BLUE);

    let status = common::get(&state, "/status").await.json();
    assert_eq!(status["backend"], "x11");
    assert_eq!(status["available"], true, "{status}");
    assert_eq!(status["displays"].as_array().unwrap().len(), 2);

    let input = |events| {
        let state = state.clone();
        async move {
            let answer = common::post(
                &state,
                "/input",
                json!({ "display": "right", "events": events }),
            )
            .await;
            assert_eq!(answer.status, StatusCode::NO_CONTENT);
        }
    };
    input(json!([{ "type": "click", "x": 0.5, "y": 0.5, "count": 2 }])).await;
    assert_eq!(
        observer.buttons(4),
        [(true, 1), (false, 1), (true, 1), (false, 1)]
    );
    assert_eq!(observer.pointer(), (960, 400));
    observer.clear();
    input(json!([{ "type": "press", "keys": ["ControlLeft", "KeyA"] }])).await;
    assert_eq!(observer.presses(2), [0xffe3, 0x61]);

    let shot = common::get(&state, "/screenshot?display=right&format=png").await;
    assert_eq!(shot.status, StatusCode::OK);
    let mut png = png::Decoder::new(std::io::Cursor::new(shot.body))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; png.output_buffer_size().unwrap()];
    let info = png.next_frame(&mut pixels).unwrap();
    assert_eq!((info.width, info.height), (640, 800));
    let channels = info.line_size / 640;
    assert_eq!(pixels[..3], rgb(BLUE));
    let corner = (799 * 640 + 639) * channels;
    assert_eq!(pixels[corner..corner + 3], rgb(BLUE));
    state.shutdown();
}
