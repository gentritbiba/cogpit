//! X11 over `x11rb`'s pure-Rust connection: RandR monitors, MIT-SHM capture
//! (plain `GetImage` when the server cannot share memory), DAMAGE to wake on
//! change, the XFixes cursor drawn into frames, XTest input, the CLIPBOARD
//! selection, and DPMS plus the screen saver to wake the screen. Keycodes are evdev + 8, which every X server on
//! Linux uses (Xorg with evdev or libinput, Xwayland, Xvfb).

#![allow(unsafe_code)]

mod capture;
mod clipboard;
mod connect;
mod keyboard;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use connect::XConnection;
use x11rb::connection::{Connection, RequestConnection};
use x11rb::cookie::VoidCookie;
use x11rb::errors::ReplyError;
use x11rb::protocol::dpms::ConnectionExt as _;
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::xproto::{
    BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ConnectionExt as _, ImageOrder, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT, Screen, ScreenSaver, Setup, Window,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::{dpms, randr, xtest};

use super::session::{GraphicalSession, X11Display};
use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::{Action, Button, InputEvent, to_pixel};
use crate::keys::Key;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, PermissionState, PixelFormat};

/// How long the monitor list input maps coordinates with may be.
const MONITORS_FRESH: Duration = Duration::from_secs(2);
/// How long a status or display list may take, connecting included.
const ANSWER_BUDGET: Duration = Duration::from_secs(3);
/// How long opening the backend or a capture may take.
const OPEN_BUDGET: Duration = Duration::from_secs(5);

pub fn open(session: &GraphicalSession, _context: &BackendContext) -> Opened {
    let Some(target) = session.x11.clone() else {
        return Err(OpenError::NotApplicable("There is no X display".into()));
    };
    connect::within(OPEN_BUDGET, || X11Backend::open(target))
        .map(|backend| Arc::new(backend) as Arc<dyn super::Backend>)
        .map_err(OpenError::Unavailable)
}

pub(super) fn lost(error: impl std::fmt::Display) -> ScreenError {
    ScreenError::Unavailable(format!("Lost the X display: {error}"))
}

/// An answer the server refused (an X error), or no answer (a lost display).
fn refused(error: ReplyError) -> ScreenError {
    match error {
        ReplyError::X11Error(error) => ScreenError::Other(format!(
            "The X server refused a request ({:?})",
            error.error_kind
        )),
        ReplyError::ConnectionError(error) => lost(error),
    }
}

/// A monitor's rectangle in root coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Rect {
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
}

impl Rect {
    fn of(displays: &[DisplayInfo], id: &str) -> Result<Self, ScreenError> {
        let display = displays
            .iter()
            .find(|display| display.id == id)
            .ok_or_else(|| ScreenError::DisplayNotFound(id.into()))?;
        Ok(Self {
            x: display.x as i16,
            y: display.y as i16,
            width: display.width as u16,
            height: display.height as u16,
        })
    }

    fn bytes(&self) -> usize {
        usize::from(self.width) * usize::from(self.height) * 4
    }
}

/// How the root window's pixels lie in memory, for the formats a frame can carry.
fn pixel_format(setup: &Setup, screen: &Screen) -> Result<PixelFormat, String> {
    let bits = setup
        .pixmap_formats
        .iter()
        .find(|format| format.depth == screen.root_depth)
        .map(|format| format.bits_per_pixel);
    let red = screen
        .allowed_depths
        .iter()
        .flat_map(|depth| &depth.visuals)
        .find(|visual| visual.visual_id == screen.root_visual)
        .map(|visual| visual.red_mask);
    match (setup.image_byte_order, bits, red) {
        (ImageOrder::LSB_FIRST, Some(32), Some(0x00ff_0000)) => Ok(PixelFormat::Bgrx8),
        (ImageOrder::LSB_FIRST, Some(32), Some(0x0000_00ff)) => Ok(PixelFormat::Rgbx8),
        _ => Err(format!(
            "This X display uses a pixel format Cogpit cannot read (depth {}, {:?} bits per pixel)",
            screen.root_depth, bits
        )),
    }
}

/// RandR 1.5 monitors, or the whole screen as one display when the server
/// has no monitors to report.
fn monitors(connection: &XConnection, root: Window) -> Result<Vec<DisplayInfo>, ScreenError> {
    let has_monitors = connection
        .extension_information(randr::X11_EXTENSION_NAME)
        .map_err(lost)?
        .is_some()
        && connection
            .randr_query_version(1, 5)
            .map_err(lost)?
            .reply()
            .is_ok_and(|version| (version.major_version, version.minor_version) >= (1, 5));
    let mut displays = Vec::new();
    if has_monitors {
        let reply = connection
            .randr_get_monitors(root, true)
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        for monitor in reply.monitors {
            let name = connection
                .get_atom_name(monitor.name)
                .map_err(lost)?
                .reply()
                .map(|reply| String::from_utf8_lossy(&reply.name).into_owned())
                .unwrap_or_else(|_| format!("monitor-{}", displays.len() + 1));
            displays.push(DisplayInfo {
                id: name.clone(),
                name,
                x: i32::from(monitor.x),
                y: i32::from(monitor.y),
                width: u32::from(monitor.width),
                height: u32::from(monitor.height),
                scale: 1.0,
                primary: monitor.primary,
            });
        }
    }
    if displays.is_empty() {
        let geometry = connection
            .get_geometry(root)
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        displays.push(DisplayInfo {
            id: "screen".into(),
            name: "Screen".into(),
            x: 0,
            y: 0,
            width: u32::from(geometry.width),
            height: u32::from(geometry.height),
            scale: 1.0,
            primary: true,
        });
    }
    if !displays.iter().any(|display| display.primary) {
        displays[0].primary = true;
    }
    Ok(displays)
}

/// X's button numbers: 1-3 left, middle, right; 8 and 9 back and forward.
fn button_number(button: Button) -> u8 {
    match button {
        Button::Left => 1,
        Button::Middle => 2,
        Button::Right => 3,
        Button::Back => 8,
        Button::Forward => 9,
    }
}

/// The wheel buttons a scroll clicks, and how many times each.
fn wheel_clicks(dx: i32, dy: i32) -> [(u8, u32); 2] {
    let vertical = if dy > 0 { 5 } else { 4 };
    let horizontal = if dx > 0 { 7 } else { 6 };
    [
        (vertical, dy.unsigned_abs()),
        (horizontal, dx.unsigned_abs()),
    ]
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct X11Backend {
    target: X11Display,
    /// Input and typing.
    connection: XConnection,
    /// Status and monitor lists, apart from input so a slow input call never
    /// holds them up.
    queries: Mutex<XConnection>,
    root: Window,
    format: PixelFormat,
    xtest: bool,
    monitors: Mutex<Option<(Instant, Vec<DisplayInfo>)>>,
    keyboard: keyboard::Keyboard,
    /// Keys Cogpit pressed and has not let go.
    pressed: Mutex<BTreeSet<u8>>,
    /// Why an input call lost the input connection, once one has.
    input_lost: Mutex<Option<String>>,
    clipboard: clipboard::Clipboard,
}

impl X11Backend {
    fn open(target: X11Display) -> Result<Self, String> {
        let (connection, screen) = connect::connect(&target)?;
        let setup = connection.setup();
        let root_screen = &setup.roots[screen];
        let format = pixel_format(setup, root_screen)?;
        let root = root_screen.root;
        let xtest = connection
            .extension_information(xtest::X11_EXTENSION_NAME)
            .ok()
            .flatten()
            .is_some()
            && connection
                .xtest_get_version(2, 2)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .is_some();
        let (queries, _) = connect::connect(&target)?;
        Ok(Self {
            target,
            connection,
            queries: Mutex::new(queries),
            root,
            format,
            xtest,
            monitors: Mutex::new(None),
            keyboard: keyboard::Keyboard::default(),
            pressed: Mutex::default(),
            input_lost: Mutex::default(),
            clipboard: clipboard::Clipboard::default(),
        })
    }

    fn refresh_monitors(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        let queries = connect::lock_within(&self.queries).map_err(lost)?;
        let displays = monitors(&queries, self.root)?;
        *lock(&self.monitors) = Some((Instant::now(), displays.clone()));
        Ok(displays)
    }

    /// `id`'s monitor, from a list at most [`MONITORS_FRESH`] old.
    fn monitor(&self, id: &str) -> Result<DisplayInfo, ScreenError> {
        let cached = lock(&self.monitors)
            .as_ref()
            .filter(|(at, _)| at.elapsed() < MONITORS_FRESH)
            .and_then(|(_, displays)| displays.iter().find(|display| display.id == id).cloned());
        match cached {
            Some(display) => Ok(display),
            None => self
                .refresh_monitors()?
                .into_iter()
                .find(|display| display.id == id)
                .ok_or_else(|| ScreenError::DisplayNotFound(id.into())),
        }
    }

    fn fake(
        &self,
        kind: u8,
        detail: u8,
        x: i16,
        y: i16,
    ) -> Result<VoidCookie<'_, XConnection>, ScreenError> {
        self.connection
            .xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x, y, 0)
            .map_err(lost)
    }

    /// The keycode X gives `code`'s key, when the server has it.
    fn keycode(&self, code: Key) -> Result<u8, ScreenError> {
        let setup = self.connection.setup();
        u8::try_from(code.evdev() + 8)
            .ok()
            .filter(|keycode| (setup.min_keycode..=setup.max_keycode).contains(keycode))
            .ok_or_else(|| ScreenError::Other(format!("This X server has no key for {code}")))
    }
    fn send_input(&self, monitor: &DisplayInfo, event: &InputEvent) -> Result<(), ScreenError> {
        let sent = match event {
            InputEvent::Move { x, y } => {
                let x = monitor.x + to_pixel(*x, monitor.width) as i32;
                let y = monitor.y + to_pixel(*y, monitor.height) as i32;
                vec![self.fake(MOTION_NOTIFY_EVENT, 0, x as i16, y as i16)?]
            }
            InputEvent::Button { button, action } => {
                let kind = match action {
                    Action::Down => BUTTON_PRESS_EVENT,
                    Action::Up => BUTTON_RELEASE_EVENT,
                };
                vec![self.fake(kind, button_number(*button), 0, 0)?]
            }
            InputEvent::Scroll { dx, dy } => {
                let mut sent = Vec::new();
                for (button, clicks) in wheel_clicks(*dx, *dy) {
                    for _ in 0..clicks {
                        sent.push(self.fake(BUTTON_PRESS_EVENT, button, 0, 0)?);
                        sent.push(self.fake(BUTTON_RELEASE_EVENT, button, 0, 0)?);
                    }
                }
                sent
            }
            InputEvent::Key { code, action } => {
                let keycode = self.keycode(*code)?;
                let kind = match action {
                    Action::Down => KEY_PRESS_EVENT,
                    Action::Up => KEY_RELEASE_EVENT,
                };
                let sent = self.fake(kind, keycode, 0, 0)?;
                connect::within(ANSWER_BUDGET, || sent.check().map_err(refused))?;
                let mut pressed = lock(&self.pressed);
                match action {
                    Action::Down => pressed.insert(keycode),
                    Action::Up => pressed.remove(&keycode),
                };
                return Ok(());
            }
            InputEvent::Text { text } => {
                // Typing takes as long as the text needs; each wait is bounded.
                let held: Vec<u8> = lock(&self.pressed).iter().copied().collect();
                return self
                    .keyboard
                    .type_text(&self.connection, self.root, text, &held);
            }
        };
        connect::within(ANSWER_BUDGET, || {
            sent.into_iter()
                .try_for_each(|cookie| cookie.check().map_err(refused))
        })
    }

    /// Why input cannot reach the server any more, if it cannot: an input
    /// call lost the connection, or the server closed it.
    fn input_lost(&self) -> Option<String> {
        lock(&self.input_lost).clone().or_else(|| {
            connect::closed(self.connection.stream())
                .then(|| "Lost the X display: it closed the input connection".to_owned())
        })
    }
}

impl Drop for X11Backend {
    fn drop(&mut self) {
        let restored = connect::within(ANSWER_BUDGET, || self.keyboard.restore(&self.connection));
        if let Err(error) = restored {
            tracing::debug!(%error, "could not give borrowed X keycodes back");
        }
    }
}

impl Backend for X11Backend {
    fn name(&self) -> &'static str {
        "x11"
    }

    fn status(&self) -> BackendStatus {
        if let Some(reason) = self.input_lost() {
            return BackendStatus::unavailable(reason);
        }
        let answered = connect::within(ANSWER_BUDGET, || {
            let queries = connect::lock_within(&self.queries).map_err(lost)?;
            queries
                .get_input_focus()
                .map_err(lost)?
                .reply()
                .map_err(refused)
        });
        if let Err(error) = answered {
            return BackendStatus::unavailable(error.to_string());
        }
        let mut status = BackendStatus::ready(true);
        if !self.xtest {
            status.input = PermissionState::Unsupported;
            status.reason = Some(
                "This X server has no XTEST extension, so Cogpit can show it but not control it"
                    .into(),
            );
        }
        status
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        connect::within(ANSWER_BUDGET, || self.refresh_monitors())
    }

    fn open_capture(
        &self,
        display: &str,
        options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        let capture = connect::within(OPEN_BUDGET, || {
            capture::X11Capture::open(&self.target, display, self.format, options.cursor)
        })?;
        Ok(Box::new(capture))
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        if !self.xtest {
            return Err(ScreenError::Unsupported);
        }
        let monitor = connect::within(ANSWER_BUDGET, || self.monitor(display))?;
        // Only what fails on the input connection counts as losing it.
        let result = self.send_input(&monitor, event);
        if let Err(ScreenError::Unavailable(reason)) = &result {
            lock(&self.input_lost).get_or_insert_with(|| reason.clone());
        }
        result
    }

    /// DPMS on, where the server has DPMS and it is off, then the screen
    /// saver reset, which also restarts the server's idle timer. Both
    /// cover the whole X screen; the server's own timeouts turn it off
    /// again later.
    fn wake(&self, display: &str) -> Result<(), ScreenError> {
        connect::within(ANSWER_BUDGET, || {
            self.monitor(display)?;
            let queries = connect::lock_within(&self.queries).map_err(lost)?;
            let has_dpms = queries
                .extension_information(dpms::X11_EXTENSION_NAME)
                .map_err(lost)?
                .is_some();
            if has_dpms {
                let info = queries
                    .dpms_info()
                    .map_err(lost)?
                    .reply()
                    .map_err(refused)?;
                // Forcing a level needs DPMS enabled; disabled, it is on.
                if info.state && info.power_level != dpms::DPMSMode::ON {
                    queries
                        .dpms_force_level(dpms::DPMSMode::ON)
                        .map_err(lost)?
                        .check()
                        .map_err(refused)?;
                }
            }
            queries
                .force_screen_saver(ScreenSaver::RESET)
                .map_err(lost)?
                .check()
                .map_err(refused)
        })
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        clipboard::read(&self.target)
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        self.clipboard.set(&self.target, text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "needs the X server scripts/x11-container-test.sh starts"]
    fn a_monitor_lookup_that_times_out_leaves_input_healthy() {
        let target = GraphicalSession::discover().x11.expect("an X display");
        let backend = X11Backend::open(target).unwrap();
        // Status and monitor lookups stuck behind someone else, the cache stale.
        let queries = backend.queries.lock().unwrap();
        *lock(&backend.monitors) = None;
        let moved = backend.inject("left", &InputEvent::Move { x: 0.5, y: 0.5 });
        assert!(
            matches!(moved, Err(ScreenError::Unavailable(_))),
            "{moved:?}"
        );
        drop(queries);
        assert_eq!(backend.input_lost(), None);
        assert!(backend.status().available);
        backend
            .inject("left", &InputEvent::Move { x: 0.5, y: 0.5 })
            .unwrap();
    }

    #[test]
    fn buttons_and_wheel_clicks_use_x_numbers() {
        assert_eq!(button_number(Button::Left), 1);
        assert_eq!(button_number(Button::Right), 3);
        assert_eq!(button_number(Button::Forward), 9);
        assert_eq!(wheel_clicks(0, 3), [(5, 3), (6, 0)]);
        assert_eq!(wheel_clicks(-2, -1), [(4, 1), (6, 2)]);
        assert_eq!(wheel_clicks(4, 0), [(4, 0), (7, 4)]);
    }

    #[test]
    fn a_monitor_rect_comes_from_its_display() {
        let displays = vec![DisplayInfo {
            id: "DP-1".into(),
            name: "DP-1".into(),
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
            scale: 1.0,
            primary: false,
        }];
        assert_eq!(
            Rect::of(&displays, "DP-1").unwrap(),
            Rect {
                x: 1920,
                y: 0,
                width: 2560,
                height: 1440
            }
        );
        assert_eq!(
            Rect::of(&displays, "DP-1").unwrap().bytes(),
            2560 * 1440 * 4
        );
        assert_eq!(
            Rect::of(&displays, "HDMI-1"),
            Err(ScreenError::DisplayNotFound("HDMI-1".into()))
        );
    }
}
