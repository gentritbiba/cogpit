//! wlroots-protocol compositors (Hyprland, Sway, river…): capture through
//! `ext-image-copy-capture` or `wlr-screencopy`, input through
//! `wlr-virtual-pointer` and `virtual-keyboard`, the clipboard through
//! `ext-`/`wlr-data-control`. `wayland-client` runs on its pure-Rust
//! backend, so nothing links libwayland; one thread owns the connection.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use self::capture::{OutputCapture, Protocol};
use self::client::Client;
use self::clipboard::DataControl;
use self::input::Input;
use self::power::Power;
use super::session::GraphicalSession;
use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::InputEvent;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, PermissionKind, PermissionState};

mod capture;
mod client;
mod clipboard;
mod hyprland;
mod image;
mod input;
mod keymap;
mod output;
mod power;

const OPEN_TIMEOUT: Duration = Duration::from_secs(3);
/// A display Cogpit woke goes back off once no capture of it ran this long.
const PUT_BACK_AFTER: Duration = Duration::from_secs(60);
/// How long asking for capture permission waits for Hyprland's prompt to show.
const PERMISSION_PROBE: Duration = Duration::from_secs(1);
/// How long `status` waits for Hyprland's IPC.
const HYPRLAND_IPC: Duration = Duration::from_millis(300);

/// `NotApplicable` when the compositor lacks the protocols, so selection
/// tries the portal next.
pub fn open(session: &GraphicalSession, _context: &BackendContext) -> Opened {
    open_with(session, Protocol::Ext, PUT_BACK_AFTER, true)
        .map(|backend| Arc::new(backend) as Arc<dyn Backend>)
}

/// Opens the backend capturing with `protocol` where the compositor offers
/// it (tests prove both), putting woken displays back after
/// `put_back_after`, and watching for activity only with `idle_notify`
/// (tests prove a compositor without it).
fn open_with(
    session: &GraphicalSession,
    protocol: Protocol,
    put_back_after: Duration,
    idle_notify: bool,
) -> Result<WlrBackend, OpenError> {
    let Some(socket) = &session.wayland else {
        return Err(OpenError::NotApplicable(
            "there is no Wayland display".into(),
        ));
    };
    let mut client = Client::connect(socket, OPEN_TIMEOUT).map_err(|error| {
        OpenError::Unavailable(format!(
            "Cogpit could not talk to the Wayland compositor at {}: {error}",
            socket.display()
        ))
    })?;
    let globals = &client.globals;
    let missing: Vec<&str> = [
        (
            globals.ext_capture.is_some() || globals.screencopy.is_some(),
            "screen copy (ext-image-copy-capture or wlr-screencopy)",
        ),
        (
            globals.pointer.is_some(),
            "a virtual pointer (wlr-virtual-pointer)",
        ),
        (
            globals.keyboard.is_some(),
            "a virtual keyboard (virtual-keyboard)",
        ),
        (globals.seat.is_some(), "a seat"),
        (globals.shm.is_some(), "shared memory (wl_shm)"),
    ]
    .into_iter()
    .filter_map(|(offered, what)| (!offered).then_some(what))
    .collect();
    if !missing.is_empty() {
        return Err(OpenError::NotApplicable(format!(
            "the compositor does not offer {}",
            missing.join(", ")
        )));
    }
    if globals.hyprland {
        client.hyprland = session
            .runtime_dir
            .as_deref()
            .and_then(|runtime| hyprland::instance_dir(runtime, socket));
    }
    if !idle_notify {
        client.globals.idle = None;
    }
    let protocol = match protocol {
        Protocol::Ext if client.globals.ext_capture.is_none() => Protocol::Screencopy,
        Protocol::Screencopy if client.globals.screencopy.is_none() => Protocol::Ext,
        protocol => protocol,
    };
    let client = Arc::new(client);
    Ok(WlrBackend {
        power: Power::new(client.clone(), put_back_after),
        client,
        input: Mutex::new(Input::default()),
        protocol,
    })
}

struct WlrBackend {
    client: Arc<Client>,
    input: Mutex<Input>,
    protocol: Protocol,
    power: Arc<Power>,
}

impl WlrBackend {
    fn input(&self) -> MutexGuard<'_, Input> {
        self.input
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Hyprland holds frames behind its prompt and none has come yet.
    fn awaiting_hyprland(&self) -> bool {
        !self.client.captured.load(Ordering::SeqCst)
            && self
                .client
                .hyprland
                .as_deref()
                .and_then(|instance| hyprland::enforces_permissions(instance, HYPRLAND_IPC))
                == Some(true)
    }
}

impl Backend for WlrBackend {
    fn name(&self) -> &'static str {
        "wlr"
    }

    fn status(&self) -> BackendStatus {
        if let Some(lost) = self.client.lost() {
            return BackendStatus::unavailable(client::lost_error(&lost).to_string());
        }
        let mut status = BackendStatus::ready(self.client.globals.data_control.is_some());
        if self.awaiting_hyprland() {
            status.capture = PermissionState::Prompt;
            status.reason = Some(hyprland::waiting_reason());
        }
        status
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        let state = self.client.shared.lock();
        if let Some(lost) = &state.lost {
            return Err(client::lost_error(lost));
        }
        let mut displays: Vec<DisplayInfo> = state
            .outputs
            .iter()
            .filter_map(|(global, output)| output.info.display(*global))
            .collect();
        output::mark_primary(&mut displays);
        Ok(displays)
    }

    fn open_capture(
        &self,
        display: &str,
        options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        let (_, output) = self.client.output(display)?;
        self.power.watched(display, || {
            let capture = OutputCapture::open(
                self.client.clone(),
                display,
                output.proxy,
                self.protocol,
                options,
            )?;
            Ok(Box::new(capture))
        })
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        self.input().inject(&self.client, display, event)
    }

    /// Hyprland shows its prompt when a capture starts, so asking starts one.
    fn request_permission(&self, kind: PermissionKind) -> Result<BackendStatus, ScreenError> {
        if kind == PermissionKind::Capture && self.awaiting_hyprland() {
            let displays = self.displays()?;
            if let Some(display) = displays.iter().find(|display| display.primary) {
                let mut capture = self.open_capture(&display.id, &CaptureOptions::default())?;
                let _ = capture.next_frame(PERMISSION_PROBE);
            }
        }
        Ok(self.status())
    }

    /// `wlr-output-power-management`'s `set_mode(on)`, confirmed by its
    /// `mode` event; put back as [`power`] says.
    fn wake(&self, display: &str) -> Result<(), ScreenError> {
        self.power.wake(display)
    }

    fn release(&self) {
        self.power.release();
    }

    fn shutdown(&self) {
        self.power.shutdown();
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        if self.client.globals.data_control.is_none() {
            return Err(ScreenError::Unsupported);
        }
        DataControl::get(&self.client)
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        let data_control = self
            .client
            .globals
            .data_control
            .as_ref()
            .ok_or(ScreenError::Unsupported)?;
        data_control.set(&self.client, text)
    }
}

/// Against a running compositor (`WAYLAND_DISPLAY`): the container proof
/// runs them with `--ignored wlr` inside headless Sway.
#[cfg(test)]
mod desktop_tests {
    use super::*;

    fn backend(protocol: Protocol) -> Arc<dyn Backend> {
        match open_with(
            &GraphicalSession::discover(),
            protocol,
            PUT_BACK_AFTER,
            true,
        ) {
            Ok(backend) => Arc::new(backend),
            Err(error) => panic!("the wlr backend did not open: {error:?}"),
        }
    }

    fn primary(backend: &dyn Backend) -> DisplayInfo {
        let displays = backend.displays().unwrap();
        assert!(!displays.is_empty(), "no displays");
        assert_eq!(displays.iter().filter(|display| display.primary).count(), 1);
        displays
            .into_iter()
            .find(|display| display.primary)
            .unwrap()
    }

    #[test]
    #[ignore = "needs a wlroots compositor"]
    fn wlr_reports_ready_status_and_displays() {
        let backend = backend(Protocol::Ext);
        let status = backend.status();
        assert!(status.available, "{status:?}");
        assert_eq!(status.capture, PermissionState::Granted);
        let display = primary(backend.as_ref());
        assert!(display.width > 0 && display.height > 0 && display.scale > 0.0);
    }

    #[test]
    #[ignore = "needs a wlroots compositor"]
    fn wlr_captures_with_either_protocol() {
        for protocol in [Protocol::Ext, Protocol::Screencopy] {
            let backend = backend(protocol);
            let display = primary(backend.as_ref());
            let mut capture = backend
                .open_capture(&display.id, &CaptureOptions { cursor: true })
                .unwrap();
            let frame = capture
                .next_frame(Duration::from_secs(5))
                .unwrap()
                .unwrap_or_else(|| panic!("{protocol:?}: no first frame"));
            frame.validate().unwrap();
            assert_eq!((frame.width, frame.height), (display.width, display.height));
            // Another capture of the same display works while this one lives.
            let mut second = backend
                .open_capture(&display.id, &CaptureOptions::default())
                .unwrap();
            assert!(second.next_frame(Duration::from_secs(5)).unwrap().is_some());
        }
    }

    /// One test, so no other test's clipboard lands in the middle.
    #[test]
    #[ignore = "needs a wlroots compositor"]
    fn wlr_clipboard_round_trips_and_keeps_the_last_concurrent_set() {
        let backend = backend(Protocol::Ext);
        let text = "héllo ✓ from the wlr backend\nsecond line";
        backend.clipboard_set(text).unwrap();
        assert_eq!(backend.clipboard_get().unwrap().as_deref(), Some(text));

        let texts: Vec<String> = (0..8).map(|n| format!("concurrent set {n}")).collect();
        std::thread::scope(|scope| {
            for text in &texts {
                let backend = backend.clone();
                scope.spawn(move || backend.clipboard_set(text).unwrap());
            }
        });
        // The source the compositor selected last must still be alive.
        let got = backend.clipboard_get().unwrap().unwrap();
        assert!(texts.contains(&got), "{got:?}");
    }

    /// Sway's IPC, as an idle daemon would switch outputs off.
    fn sway(command: &str) -> String {
        let output = std::process::Command::new("swaymsg")
            .args(command.split(' '))
            .output()
            .expect("swaymsg runs");
        assert!(output.status.success(), "swaymsg {command}: {output:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn sway_power(display: &str) -> bool {
        let outputs: serde_json::Value = serde_json::from_str(&sway("-t get_outputs")).unwrap();
        outputs
            .as_array()
            .unwrap()
            .iter()
            .find(|output| output["name"] == display)
            .unwrap_or_else(|| panic!("no output {display}"))["power"]
            .as_bool()
            .unwrap()
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_wakes_a_display_switched_off_to_save_power() {
        let backend = backend(Protocol::Ext);
        let display = primary(backend.as_ref());
        sway(&format!("output {} power off", display.id));
        assert!(!sway_power(&display.id));
        let mut capture = backend
            .open_capture(&display.id, &CaptureOptions::default())
            .unwrap();
        let error = (0..20)
            .find_map(|_| capture.next_frame(Duration::from_millis(500)).err())
            .expect("a capture of a display switched off fails");
        assert!(matches!(error, ScreenError::Asleep(_)), "{error:?}");
        drop(capture);

        backend.wake(&display.id).unwrap();
        assert!(sway_power(&display.id));
        // Awake already: nothing to do.
        backend.wake(&display.id).unwrap();
        assert!(sway_power(&display.id));
        assert!(matches!(
            backend.wake("no-such-output"),
            Err(ScreenError::DisplayNotFound(_))
        ));
    }

    fn backend_with(put_back_after: Duration, idle_notify: bool) -> Arc<WlrBackend> {
        let session = GraphicalSession::discover();
        match open_with(&session, Protocol::Ext, put_back_after, idle_notify) {
            Ok(backend) => Arc::new(backend),
            Err(error) => panic!("the wlr backend did not open: {error:?}"),
        }
    }

    /// Switches the primary display off as an idle daemon would, then wakes it.
    fn asleep_then_woken(backend: &dyn Backend) -> String {
        let display = primary(backend).id;
        sway(&format!("output {display} power off"));
        assert!(!sway_power(&display));
        backend.wake(&display).unwrap();
        assert!(sway_power(&display));
        display
    }

    fn eventually(within: Duration, check: impl Fn() -> bool) -> bool {
        let deadline = std::time::Instant::now() + within;
        while std::time::Instant::now() < deadline {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        check()
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_puts_a_display_it_woke_back_once_nothing_captures_it() {
        let backend = backend_with(Duration::from_secs(1), true);
        let display = asleep_then_woken(backend.as_ref());
        let capture = backend
            .open_capture(&display, &CaptureOptions::default())
            .unwrap();
        std::thread::sleep(Duration::from_millis(2500));
        assert!(sway_power(&display), "put back while a capture ran");
        drop(capture);
        std::thread::sleep(Duration::from_millis(500));
        assert!(sway_power(&display), "put back before its time");
        assert!(eventually(Duration::from_secs(3), || !sway_power(&display)));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_leaves_a_display_it_woke_on_once_the_person_is_active() {
        let backend = backend_with(Duration::from_secs(1), true);
        let person = self::backend(Protocol::Ext);
        let display = asleep_then_woken(backend.as_ref());
        // The person's pointer, from another connection, right after the wake.
        person
            .inject(&display, &InputEvent::Move { x: 0.3, y: 0.3 })
            .unwrap();
        std::thread::sleep(Duration::from_secs(3));
        assert!(sway_power(&display));
        backend.release();
        assert!(sway_power(&display), "release put back a display in use");
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_a_put_back_held_up_while_the_person_acts_leaves_the_display_on() {
        let backend = backend_with(Duration::from_secs(1), true);
        let person = self::backend(Protocol::Ext);
        let display = asleep_then_woken(backend.as_ref());
        std::thread::sleep(Duration::from_millis(500));
        // The put-back falls due while the power control is held up...
        let slow = backend.client.power_control_held();
        std::thread::sleep(Duration::from_millis(1000));
        // ...and the person acts meanwhile.
        person
            .inject(&display, &InputEvent::Move { x: 0.6, y: 0.6 })
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        drop(slow);
        std::thread::sleep(Duration::from_millis(1500));
        assert!(sway_power(&display));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_never_puts_back_a_display_that_was_already_on() {
        let backend = backend_with(Duration::from_secs(1), true);
        let display = primary(backend.as_ref()).id;
        sway(&format!("output {display} power on"));
        backend.wake(&display).unwrap();
        backend.wake(&display).unwrap();
        // A capture that ends starts the put-back clock of a woken display.
        let mut capture = backend
            .open_capture(&display, &CaptureOptions::default())
            .unwrap();
        assert!(
            capture
                .next_frame(Duration::from_secs(5))
                .unwrap()
                .is_some()
        );
        drop(capture);
        std::thread::sleep(Duration::from_millis(2500));
        assert!(sway_power(&display), "put back by the timer");
        backend.release();
        assert!(sway_power(&display), "put back by a release");
        backend.shutdown();
        assert!(sway_power(&display), "put back by the shutdown");
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_leaves_a_display_it_woke_on_without_idle_notify() {
        let backend = backend_with(Duration::from_secs(1), false);
        let display = asleep_then_woken(backend.as_ref());
        std::thread::sleep(Duration::from_secs(3));
        assert!(sway_power(&display));
        backend.release();
        assert!(sway_power(&display));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_puts_displays_it_woke_back_when_sharing_goes_off_and_at_shutdown() {
        let backend = backend_with(PUT_BACK_AFTER, true);
        let display = asleep_then_woken(backend.as_ref());
        backend.release();
        assert!(!sway_power(&display));
        // Waking works again after a release.
        backend.wake(&display).unwrap();
        assert!(sway_power(&display));
        backend.shutdown();
        assert!(!sway_power(&display));
        sway(&format!("output {display} power on"));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_power_checks_never_make_a_wake_fail() {
        let socket = GraphicalSession::discover()
            .wayland
            .expect("a Wayland display");
        let client = Arc::new(Client::connect(&socket, OPEN_TIMEOUT).unwrap());
        let display = primary(self::backend(Protocol::Ext).as_ref()).id;
        let (_, output) = client.output(&display).unwrap();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // A capture asking whether its display is on, over and over.
        let checker = {
            let (client, output, done) = (client.clone(), output.proxy.clone(), done.clone());
            std::thread::spawn(move || {
                while !done.load(Ordering::SeqCst) {
                    client.powered(&output, Duration::from_secs(2));
                }
            })
        };
        for round in 0..40 {
            let on = round % 2 == 1;
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            if let Err(error) = client.set_power(&display, &output.proxy, on, deadline, || true) {
                done.store(true, Ordering::SeqCst);
                panic!("round {round}: {error}");
            }
        }
        done.store(true, Ordering::SeqCst);
        checker.join().unwrap();
        assert!(sway_power(&display));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_a_capture_opening_as_a_woken_display_goes_back_is_never_left_frozen() {
        let backend = backend_with(Duration::from_secs(1), true);
        for offset in [900, 980, 1000, 1020, 1100] {
            let display = asleep_then_woken(backend.as_ref());
            std::thread::sleep(Duration::from_millis(offset));
            let mut capture = backend
                .open_capture(&display, &CaptureOptions::default())
                .unwrap();
            let mut asleep = false;
            for _ in 0..6 {
                match capture.next_frame(Duration::from_millis(500)) {
                    Err(ScreenError::Asleep(_)) => asleep = true,
                    Err(error) => panic!("{offset} ms: {error:?}"),
                    Ok(_) => {}
                }
            }
            // Either the capture kept it on, or it opened after and says so.
            assert!(
                sway_power(&display) || asleep,
                "{offset} ms: off under a capture"
            );
            drop(capture);
        }
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_a_wake_under_way_when_the_core_stops_is_put_back() {
        let backend = backend_with(PUT_BACK_AFTER, true);
        let display = primary(backend.as_ref()).id;
        sway(&format!("output {display} power off"));
        let waking = {
            let (backend, display) = (backend.clone(), display.clone());
            std::thread::spawn(move || backend.wake(&display))
        };
        std::thread::sleep(Duration::from_millis(1));
        backend.shutdown();
        let woken = waking.join().unwrap();
        assert!(!sway_power(&display), "left on after shutdown ({woken:?})");
        assert!(matches!(
            backend.wake(&display),
            Err(ScreenError::Unavailable(_))
        ));
        sway(&format!("output {display} power on"));
    }

    #[test]
    #[ignore = "needs Sway; switches its primary output off and on"]
    fn wlr_a_wake_held_up_past_the_shutdown_never_turns_the_display_on() {
        let backend = backend_with(PUT_BACK_AFTER, true);
        let display = primary(backend.as_ref()).id;
        sway(&format!("output {display} power off"));
        // A compositor slow to hand out the power control.
        let slow = backend.client.power_control_held();
        let waking = {
            let (backend, display) = (backend.clone(), display.clone());
            std::thread::spawn(move || backend.wake(&display))
        };
        std::thread::sleep(Duration::from_millis(100));
        let stopping = std::time::Instant::now();
        backend.shutdown();
        assert!(stopping.elapsed() < Duration::from_secs(1));
        drop(slow);
        let woken = waking.join().unwrap();
        assert!(
            matches!(woken, Err(ScreenError::Unavailable(_))),
            "{woken:?}"
        );
        assert!(!sway_power(&display));
        sway(&format!("output {display} power on"));
    }

    #[test]
    #[ignore = "needs a wlroots compositor"]
    fn wlr_refuses_an_unknown_display() {
        let backend = backend(Protocol::Ext);
        assert!(matches!(
            backend.open_capture("no-such-output", &CaptureOptions::default()),
            Err(ScreenError::DisplayNotFound(_))
        ));
        assert!(matches!(
            backend.inject("no-such-output", &InputEvent::Move { x: 0.5, y: 0.5 }),
            Err(ScreenError::DisplayNotFound(_))
        ));
    }
}
