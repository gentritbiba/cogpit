//! The connection to the compositor. One thread reads and dispatches its
//! events into [`State`]; every other thread sends requests on the shared
//! connection and waits on [`Shared`] for the answers.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError, mpsc};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec};
use wayland_client::backend::WaylandError;
use wayland_client::protocol::{
    wl_buffer, wl_callback, wl_display, wl_keyboard, wl_output, wl_registry, wl_seat, wl_shm,
    wl_shm_pool,
};
use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum, delegate_noop};
use wayland_protocols::ext::idle_notify::v1::client::{
    ext_idle_notification_v1, ext_idle_notifier_v1,
};
use wayland_protocols::ext::image_capture_source::v1::client::{
    ext_image_capture_source_v1, ext_output_image_capture_source_manager_v1,
};
use wayland_protocols::ext::image_copy_capture::v1::client::ext_image_copy_capture_manager_v1;
use wayland_protocols::xdg::xdg_output::zv1::client::{zxdg_output_manager_v1, zxdg_output_v1};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1, zwp_virtual_keyboard_v1,
};
use wayland_protocols_wlr::output_power_management::v1::client::{
    zwlr_output_power_manager_v1, zwlr_output_power_v1,
};
use wayland_protocols_wlr::screencopy::v1::client::zwlr_screencopy_manager_v1;
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1, zwlr_virtual_pointer_v1,
};

use super::capture::{FrameState, SessionState};
use super::clipboard::{ClipboardState, DataControl};
use super::output::{Output, OutputInfo};
use crate::error::ScreenError;

/// How long the dispatch thread waits for events before it checks whether
/// it should stop.
const POLL: Duration = Duration::from_millis(200);
/// An activity watch goes idle this soon, so the person's next input
/// resumes it.
const IDLE_AFTER_MS: u32 = 1;

/// What event handlers wrote, for the threads waiting on it.
#[derive(Default)]
pub(super) struct State {
    /// Why the connection ended, once it has.
    pub lost: Option<String>,
    /// By `wl_output` global name.
    pub outputs: BTreeMap<u32, Output>,
    pub syncs: HashMap<u64, bool>,
    /// Output power controls Cogpit holds, by id.
    pub power: HashMap<u64, PowerControl>,
    /// Activity watches that went idle, and those that saw the person act.
    pub idled: HashSet<u64>,
    pub resumed: HashSet<u64>,
    pub seat_keymap: Option<String>,
    /// What the seat offers clients right now.
    pub seat_capabilities: Option<wl_seat::Capability>,
    pub frames: HashMap<u64, FrameState>,
    pub sessions: HashMap<u64, SessionState>,
    pub clipboard: ClipboardState,
}

#[derive(Default)]
pub(super) struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    ids: AtomicU64,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn update(&self, change: impl FnOnce(&mut State)) {
        change(&mut self.lock());
        self.changed.notify_all();
    }

    pub fn next_id(&self) -> u64 {
        self.ids.fetch_add(1, Ordering::Relaxed)
    }

    /// Waits until `ready` returns a value, the connection is lost, or
    /// `deadline` passes (`Ok(None)`).
    pub fn wait<T>(
        &self,
        deadline: Instant,
        mut ready: impl FnMut(&mut State) -> Option<T>,
    ) -> Result<Option<T>, ScreenError> {
        let mut state = self.lock();
        loop {
            if let Some(value) = ready(&mut state) {
                return Ok(Some(value));
            }
            if let Some(lost) = &state.lost {
                return Err(lost_error(lost));
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            state = self
                .changed
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }
}

pub(super) fn lost_error(reason: &str) -> ScreenError {
    ScreenError::Unavailable(format!(
        "The connection to the Wayland compositor ended: {reason}"
    ))
}

/// What the compositor said about an output's power control.
#[derive(Debug, Default)]
pub(super) struct PowerControl {
    /// The latest mode: `Some(true)` when on.
    pub on: Option<bool>,
    /// The control is unusable (another program holds it, or the output
    /// cannot switch off or went away).
    pub failed: bool,
}

/// What [`Client::set_power`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Switched {
    /// The output already was in that mode.
    Already,
    /// The compositor confirmed the change.
    Changed,
    /// Not sent: the caller no longer wanted it when it was due.
    Withheld,
}

/// The globals this backend uses, bound once at connection.
#[derive(Clone)]
pub(super) struct Globals {
    pub display: wl_display::WlDisplay,
    pub shm: Option<wl_shm::WlShm>,
    pub seat: Option<wl_seat::WlSeat>,
    pub ext_capture: Option<(
        ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1,
        ext_output_image_capture_source_manager_v1::ExtOutputImageCaptureSourceManagerV1,
    )>,
    pub screencopy: Option<zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1>,
    pub output_power: Option<zwlr_output_power_manager_v1::ZwlrOutputPowerManagerV1>,
    pub idle: Option<ext_idle_notifier_v1::ExtIdleNotifierV1>,
    pub pointer: Option<zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1>,
    pub keyboard: Option<zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1>,
    pub data_control: Option<DataControl>,
    /// The compositor is Hyprland (it offers `hyprland_*` globals).
    pub hyprland: bool,
}

pub(super) struct Client {
    pub conn: Connection,
    pub qh: QueueHandle<Handler>,
    pub shared: Arc<Shared>,
    pub globals: Globals,
    /// Hyprland's instance directory, for its IPC socket.
    pub hyprland: Option<PathBuf>,
    /// A frame has arrived since the backend opened.
    pub captured: AtomicBool,
    /// Held for the life of every output power control this client makes:
    /// the compositor grants one per output and fails another, ours too.
    power_control: Mutex<()>,
    stop: Arc<AtomicBool>,
}

impl Client {
    /// Connects to the compositor at `socket` and binds what it offers.
    /// Gives up after `timeout` if the compositor does not answer.
    pub fn connect(socket: &Path, timeout: Duration) -> Result<Self, String> {
        let stream = UnixStream::connect(socket).map_err(|error| error.to_string())?;
        let hang_up = stream.try_clone().map_err(|error| error.to_string())?;
        let conn = Connection::from_socket(stream).map_err(|error| error.to_string())?;
        let shared = Arc::new(Shared::default());
        let stop = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = mpsc::channel();
        let (thread_conn, thread_shared, thread_stop) =
            (conn.clone(), shared.clone(), stop.clone());
        std::thread::Builder::new()
            .name("screen-wayland".into())
            .spawn(move || match setup(&thread_conn, thread_shared.clone()) {
                Ok((queue, handler, globals)) => {
                    let qh = queue.handle();
                    if sender.send(Ok((globals, qh))).is_ok() {
                        dispatch(queue, handler, &thread_shared, &thread_stop);
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error));
                }
            })
            .map_err(|error| error.to_string())?;
        match receiver.recv_timeout(timeout) {
            Ok(Ok((globals, qh))) => Ok(Self {
                conn,
                qh,
                shared,
                globals,
                hyprland: None,
                captured: AtomicBool::new(false),
                power_control: Mutex::new(()),
                stop,
            }),
            Ok(Err(error)) => Err(error),
            Err(_) => {
                stop.store(true, Ordering::SeqCst);
                // Fails the setup thread's blocked read, so it ends.
                let _ = hang_up.shutdown(std::net::Shutdown::Both);
                Err(format!(
                    "it did not answer within {} seconds",
                    timeout.as_secs()
                ))
            }
        }
    }

    pub fn lost(&self) -> Option<String> {
        self.shared.lock().lost.clone()
    }

    /// Sends queued requests. A full socket is left to the dispatch thread,
    /// which flushes before every read.
    pub fn flush(&self) -> Result<(), ScreenError> {
        match self.conn.flush() {
            Ok(()) => Ok(()),
            Err(WaylandError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {
                Ok(())
            }
            Err(error) => Err(lost_error(&error.to_string())),
        }
    }

    /// Waits until the compositor has handled every request sent so far.
    pub fn roundtrip(&self, timeout: Duration) -> Result<(), ScreenError> {
        let id = self.shared.next_id();
        self.shared.lock().syncs.insert(id, false);
        self.globals.display.sync(&self.qh, id);
        self.flush()?;
        let done = self.shared.wait(Instant::now() + timeout, |state| {
            (state.syncs.get(&id) == Some(&true)).then(|| state.syncs.remove(&id))
        });
        if !matches!(done, Ok(Some(_))) {
            self.shared.lock().syncs.remove(&id);
        }
        match done? {
            Some(_) => Ok(()),
            None => Err(ScreenError::Unavailable(
                "The Wayland compositor stopped answering".into(),
            )),
        }
    }

    /// Whether `output` is powered on, when the compositor says. The
    /// compositor lets one client at a time hold an output's power control,
    /// so it is held only for this question.
    pub fn powered(&self, output: &wl_output::WlOutput, within: Duration) -> Option<bool> {
        let manager = self.globals.output_power.as_ref()?;
        let deadline = Instant::now() + within;
        let _held = self.hold_power_control(deadline)?;
        let id = self.shared.next_id();
        self.shared.lock().power.insert(id, PowerControl::default());
        let power = manager.get_output_power(output, &self.qh, id);
        let answered = self.roundtrip(deadline.saturating_duration_since(Instant::now()));
        power.destroy();
        let _ = self.flush();
        let mode = self
            .shared
            .lock()
            .power
            .remove(&id)
            .and_then(|control| control.on);
        answered.ok().and(mode)
    }

    /// Switches `display`'s `output` on or off, unless `wanted` says no
    /// just before the change is sent, and waits until the compositor
    /// confirms it, or `deadline`. Holds its power control only meanwhile,
    /// as [`Client::powered`] does. `Unsupported` when the compositor
    /// offers no output power management.
    pub fn set_power(
        &self,
        display: &str,
        output: &wl_output::WlOutput,
        on: bool,
        deadline: Instant,
        wanted: impl Fn() -> bool,
    ) -> Result<Switched, ScreenError> {
        let manager = self
            .globals
            .output_power
            .as_ref()
            .ok_or(ScreenError::Unsupported)?;
        let _held = self.hold_power_control(deadline).ok_or_else(|| {
            ScreenError::Other(format!(
                "Cogpit was still checking whether the display {display} is on; try again"
            ))
        })?;
        let id = self.shared.next_id();
        self.shared.lock().power.insert(id, PowerControl::default());
        let control = manager.get_output_power(output, &self.qh, id);
        let switched = self.switch(&control, id, on, deadline, wanted);
        control.destroy();
        let _ = self.flush();
        self.shared.lock().power.remove(&id);
        let state = if on { "on" } else { "off" };
        match switched? {
            Some(Ok(switched)) => Ok(switched),
            Some(Err(())) => Err(ScreenError::Other(format!(
                "The compositor would not switch the display {display} {state}; another program may control its power"
            ))),
            None => Err(ScreenError::Other(format!(
                "The compositor did not confirm that the display {display} is {state}"
            ))),
        }
    }

    /// Holds this client's power control lock, as a slow compositor would.
    #[cfg(test)]
    pub fn power_control_held(&self) -> MutexGuard<'_, ()> {
        self.power_control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Waits until `deadline` for this client's other power control to end.
    fn hold_power_control(&self, deadline: Instant) -> Option<MutexGuard<'_, ()>> {
        loop {
            match self.power_control.try_lock() {
                Ok(held) => return Some(held),
                Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(TryLockError::WouldBlock) => return None,
            }
        }
    }

    /// `Some(Err(()))` when the control failed, `None` at the deadline.
    fn switch(
        &self,
        control: &zwlr_output_power_v1::ZwlrOutputPowerV1,
        id: u64,
        on: bool,
        deadline: Instant,
        wanted: impl Fn() -> bool,
    ) -> Result<Option<Result<Switched, ()>>, ScreenError> {
        self.flush()?;
        let mode = |state: &mut State| {
            let control = state.power.get(&id)?;
            if control.failed {
                return Some(Err(()));
            }
            control.on.map(Ok)
        };
        match self.shared.wait(deadline, mode)? {
            None => return Ok(None),
            Some(Err(())) => return Ok(Some(Err(()))),
            Some(Ok(now)) if now == on => return Ok(Some(Ok(Switched::Already))),
            Some(Ok(_)) if !wanted() => return Ok(Some(Ok(Switched::Withheld))),
            Some(Ok(_)) => {}
        }
        control.set_mode(if on {
            zwlr_output_power_v1::Mode::On
        } else {
            zwlr_output_power_v1::Mode::Off
        });
        self.flush()?;
        let confirmed = self.shared.wait(deadline, |state| match mode(state)? {
            Ok(now) if now == on => Some(Ok(Switched::Changed)),
            Ok(_) => None,
            Err(()) => Some(Err(())),
        })?;
        Ok(confirmed)
    }

    /// Starts watching the seat for the person's activity, when the
    /// compositor offers `ext-idle-notify`. A watch reports activity only
    /// after it went idle, so this waits until `deadline` for that; `None`
    /// when it does not (the person is using the computer right now).
    pub fn watch_activity(self: &Arc<Self>, deadline: Instant) -> Option<Activity> {
        let notifier = self.globals.idle.as_ref()?;
        let seat = self.globals.seat.as_ref()?;
        let id = self.shared.next_id();
        // Version 2's watch ignores idle inhibitors, which would hold it awake.
        let notification = if notifier.version() >= 2 {
            notifier.get_input_idle_notification(IDLE_AFTER_MS, seat, &self.qh, id)
        } else {
            notifier.get_idle_notification(IDLE_AFTER_MS, seat, &self.qh, id)
        };
        let activity = Activity {
            client: self.clone(),
            notification,
            id,
        };
        self.flush().ok()?;
        let idled = self
            .shared
            .wait(deadline, |state| state.idled.contains(&id).then_some(()));
        matches!(idled, Ok(Some(()))).then_some(activity)
    }

    /// The `wl_output` global showing `display`, and what it reports.
    pub fn output(&self, display: &str) -> Result<(u32, Output), ScreenError> {
        let state = self.shared.lock();
        if let Some(lost) = &state.lost {
            return Err(lost_error(lost));
        }
        state
            .outputs
            .iter()
            .find(|(global, output)| {
                output
                    .info
                    .display(**global)
                    .is_some_and(|info| info.id == display)
            })
            .map(|(global, output)| (*global, output.clone()))
            .ok_or_else(|| ScreenError::DisplayNotFound(display.into()))
    }
}

/// Watches the seat for the person's activity from when it was made.
pub(super) struct Activity {
    client: Arc<Client>,
    notification: ext_idle_notification_v1::ExtIdleNotificationV1,
    id: u64,
}

impl Activity {
    /// Whether the person used a keyboard, pointer or other input since.
    pub fn seen(&self) -> bool {
        self.client.shared.lock().resumed.contains(&self.id)
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        self.notification.destroy();
        let _ = self.client.flush();
        let mut state = self.client.shared.lock();
        state.idled.remove(&self.id);
        state.resumed.remove(&self.id);
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

type Setup = (EventQueue<Handler>, Handler, Globals);

/// The first roundtrips: globals, then everything bound from them.
fn setup(conn: &Connection, shared: Arc<Shared>) -> Result<Setup, String> {
    let mut queue = conn.new_event_queue();
    let qh = queue.handle();
    let display = conn.display();
    let registry = display.get_registry(&qh, ());
    let mut handler = Handler {
        shared,
        xdg_output: None,
        advertised: Vec::new(),
        ready: false,
    };
    queue
        .roundtrip(&mut handler)
        .map_err(|error| error.to_string())?;
    let globals = handler.bind(display, &registry, &qh);
    handler.ready = true;
    queue
        .roundtrip(&mut handler)
        .map_err(|error| error.to_string())?;
    // A seat with a keyboard sends its keymap, which key events then use.
    if handler.shared.lock().seat_keymap.is_none()
        && let Some(seat) = &globals.seat
        && seat.version() >= 3
        && handler
            .shared
            .lock()
            .seat_capabilities
            .is_some_and(|capabilities| capabilities.contains(wl_seat::Capability::Keyboard))
    {
        let keyboard = seat.get_keyboard(&qh, ());
        queue
            .roundtrip(&mut handler)
            .map_err(|error| error.to_string())?;
        keyboard.release();
    }
    Ok((queue, handler, globals))
}

/// Reads and dispatches events until told to stop or the connection ends.
fn dispatch(
    mut queue: EventQueue<Handler>,
    mut handler: Handler,
    shared: &Shared,
    stop: &AtomicBool,
) {
    let lost = loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        if let Err(error) = queue.dispatch_pending(&mut handler) {
            break error.to_string();
        }
        match queue.flush() {
            Err(WaylandError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(error) => break error.to_string(),
            Ok(()) => {}
        }
        let Some(guard) = queue.prepare_read() else {
            continue;
        };
        let readable = {
            let fd = guard.connection_fd();
            let mut fds = [PollFd::new(&fd, PollFlags::IN)];
            let timeout = Timespec::try_from(POLL).unwrap_or_default();
            rustix::event::poll(&mut fds, Some(&timeout)).unwrap_or(0) > 0
        };
        if readable {
            match guard.read() {
                Ok(_) => {}
                Err(WaylandError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(error) => break error.to_string(),
            }
        }
    };
    tracing::info!(%lost, "the Wayland connection ended");
    shared.update(|state| state.lost = Some(lost));
}

/// The dispatch thread's state: event handlers write into [`Shared`].
pub(super) struct Handler {
    pub shared: Arc<Shared>,
    xdg_output: Option<zxdg_output_manager_v1::ZxdgOutputManagerV1>,
    /// `(name, interface, version)` of each global the first roundtrip listed.
    advertised: Vec<(u32, String, u32)>,
    ready: bool,
}

impl Handler {
    fn advertised(&self, interface: &str) -> Option<(u32, u32)> {
        self.advertised
            .iter()
            .find(|(_, name, _)| name == interface)
            .map(|(global, _, version)| (*global, *version))
    }

    fn bind_one<I, U>(
        &self,
        registry: &wl_registry::WlRegistry,
        qh: &QueueHandle<Self>,
        newest: u32,
        udata: U,
    ) -> Option<I>
    where
        I: Proxy + 'static,
        U: Send + Sync + 'static,
        Self: Dispatch<I, U>,
    {
        let (global, version) = self.advertised(I::interface().name)?;
        Some(registry.bind(global, version.min(newest), qh, udata))
    }

    fn bind(
        &mut self,
        display: wl_display::WlDisplay,
        registry: &wl_registry::WlRegistry,
        qh: &QueueHandle<Self>,
    ) -> Globals {
        self.xdg_output = self.bind_one(registry, qh, 3, ());
        let outputs: Vec<(u32, u32)> = self
            .advertised
            .iter()
            .filter(|(_, interface, _)| interface == "wl_output")
            .map(|(global, _, version)| (*global, *version))
            .collect();
        for (global, version) in outputs {
            self.bind_output(registry, qh, global, version);
        }
        let seat: Option<wl_seat::WlSeat> = self.bind_one(registry, qh, 5, ());
        let ext_capture =
            self.bind_one(registry, qh, 1, ())
                .zip(self.bind_one(registry, qh, 1, ()));
        let data_control = seat.as_ref().and_then(|seat| {
            DataControl::bind(|interface| self.advertised(interface), registry, seat, qh)
        });
        Globals {
            display,
            shm: self.bind_one(registry, qh, 1, ()),
            ext_capture,
            screencopy: self.bind_one(registry, qh, 3, ()),
            output_power: self.bind_one(registry, qh, 1, ()),
            idle: self.bind_one(registry, qh, 2, ()),
            pointer: self.bind_one(registry, qh, 2, ()),
            keyboard: self.bind_one(registry, qh, 1, ()),
            data_control,
            hyprland: self
                .advertised
                .iter()
                .any(|(_, interface, _)| interface.starts_with("hyprland_")),
            seat,
        }
    }

    fn bind_output(
        &self,
        registry: &wl_registry::WlRegistry,
        qh: &QueueHandle<Self>,
        global: u32,
        version: u32,
    ) {
        let proxy: wl_output::WlOutput = registry.bind(global, version.min(4), qh, global);
        let xdg = self
            .xdg_output
            .as_ref()
            .map(|manager| manager.get_xdg_output(&proxy, qh, global));
        self.shared.update(|state| {
            state.outputs.insert(
                global,
                Output {
                    proxy,
                    xdg,
                    info: OutputInfo {
                        scale: 1,
                        ..OutputInfo::default()
                    },
                },
            );
        });
    }

    fn output_info(&self, global: u32, change: impl FnOnce(&mut OutputInfo)) {
        self.shared.update(|state| {
            if let Some(output) = state.outputs.get_mut(&global) {
                change(&mut output.info);
            }
        });
    }
}

impl Dispatch<wl_registry::WlRegistry, ()> for Handler {
    fn event(
        handler: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            wl_registry::Event::Global {
                name,
                interface,
                version,
            } => {
                if !handler.ready {
                    handler.advertised.push((name, interface, version));
                } else if interface == "wl_output" {
                    handler.bind_output(registry, qh, name, version);
                }
            }
            wl_registry::Event::GlobalRemove { name } => {
                let removed = handler.shared.lock().outputs.remove(&name);
                if let Some(output) = removed {
                    if let Some(xdg) = output.xdg {
                        xdg.destroy();
                    }
                    if output.proxy.version() >= 3 {
                        output.proxy.release();
                    }
                    handler.shared.update(|_| {});
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_output::WlOutput, u32> for Handler {
    fn event(
        handler: &mut Self,
        _: &wl_output::WlOutput,
        event: wl_output::Event,
        global: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        handler.output_info(*global, |info| match event {
            wl_output::Event::Geometry {
                x,
                y,
                make,
                model,
                transform,
                ..
            } => {
                info.position = (x, y);
                info.make = Some(make);
                info.model = Some(model);
                if let WEnum::Value(transform) = transform {
                    info.transform = Some(transform);
                }
            }
            wl_output::Event::Mode {
                flags: WEnum::Value(flags),
                width,
                height,
                ..
            } if flags.contains(wl_output::Mode::Current) => info.mode = Some((width, height)),
            wl_output::Event::Scale { factor } => info.scale = factor,
            wl_output::Event::Name { name } => info.name = Some(name),
            wl_output::Event::Description { description } => {
                info.description = Some(description);
            }
            _ => {}
        });
    }
}

impl Dispatch<zxdg_output_v1::ZxdgOutputV1, u32> for Handler {
    fn event(
        handler: &mut Self,
        _: &zxdg_output_v1::ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        global: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        handler.output_info(*global, |info| match event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => info.logical_position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                info.logical_size = Some((width, height));
            }
            zxdg_output_v1::Event::Name { name } => {
                info.name.get_or_insert(name);
            }
            zxdg_output_v1::Event::Description { description } => {
                info.description.get_or_insert(description);
            }
            _ => {}
        });
    }
}

impl Dispatch<wl_seat::WlSeat, ()> for Handler {
    fn event(
        handler: &mut Self,
        _: &wl_seat::WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_seat::Event::Capabilities {
            capabilities: WEnum::Value(capabilities),
        } = event
        {
            handler
                .shared
                .update(|state| state.seat_capabilities = Some(capabilities));
        }
    }
}

impl Dispatch<wl_keyboard::WlKeyboard, ()> for Handler {
    fn event(
        handler: &mut Self,
        _: &wl_keyboard::WlKeyboard,
        event: wl_keyboard::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_keyboard::Event::Keymap {
            format: WEnum::Value(wl_keyboard::KeymapFormat::XkbV1),
            fd,
            size,
        } = event
        {
            let mut text = vec![0; size as usize];
            if File::from(fd).read_exact_at(&mut text, 0).is_ok() {
                let text = String::from_utf8_lossy(&text)
                    .trim_end_matches('\0')
                    .to_owned();
                handler
                    .shared
                    .update(|state| state.seat_keymap = Some(text));
            }
        }
    }
}

impl Dispatch<wl_callback::WlCallback, u64> for Handler {
    fn event(
        handler: &mut Self,
        _: &wl_callback::WlCallback,
        event: wl_callback::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_callback::Event::Done { .. } = event {
            handler.shared.update(|state| {
                if let Some(done) = state.syncs.get_mut(id) {
                    *done = true;
                }
            });
        }
    }
}

delegate_noop!(Handler: ignore wl_shm::WlShm);
delegate_noop!(Handler: ignore wl_shm_pool::WlShmPool);
delegate_noop!(Handler: ignore wl_buffer::WlBuffer);
delegate_noop!(Handler: zxdg_output_manager_v1::ZxdgOutputManagerV1);
delegate_noop!(Handler: ext_image_copy_capture_manager_v1::ExtImageCopyCaptureManagerV1);
delegate_noop!(Handler: ext_output_image_capture_source_manager_v1::ExtOutputImageCaptureSourceManagerV1);
delegate_noop!(Handler: ext_image_capture_source_v1::ExtImageCaptureSourceV1);
delegate_noop!(Handler: zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1);
delegate_noop!(Handler: zwlr_output_power_manager_v1::ZwlrOutputPowerManagerV1);
delegate_noop!(Handler: ext_idle_notifier_v1::ExtIdleNotifierV1);

impl Dispatch<ext_idle_notification_v1::ExtIdleNotificationV1, u64> for Handler {
    fn event(
        handler: &mut Self,
        notification: &ext_idle_notification_v1::ExtIdleNotificationV1,
        event: ext_idle_notification_v1::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            ext_idle_notification_v1::Event::Idled => handler.shared.update(|state| {
                state.idled.insert(*id);
            }),
            ext_idle_notification_v1::Event::Resumed => {
                // Seen once is enough; destroyed so input sends nothing more.
                notification.destroy();
                handler.shared.update(|state| {
                    state.resumed.insert(*id);
                });
            }
            _ => {}
        }
    }
}

impl Dispatch<zwlr_output_power_v1::ZwlrOutputPowerV1, u64> for Handler {
    fn event(
        handler: &mut Self,
        _: &zwlr_output_power_v1::ZwlrOutputPowerV1,
        event: zwlr_output_power_v1::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        handler.shared.update(|state| {
            let Some(control) = state.power.get_mut(id) else {
                return;
            };
            match event {
                zwlr_output_power_v1::Event::Mode {
                    mode: WEnum::Value(mode),
                } => control.on = Some(mode == zwlr_output_power_v1::Mode::On),
                zwlr_output_power_v1::Event::Failed => control.failed = true,
                _ => {}
            }
        });
    }
}
delegate_noop!(Handler: zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1);
delegate_noop!(Handler: zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1);
delegate_noop!(Handler: zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1);
delegate_noop!(Handler: zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1);

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::os::unix::net::UnixListener;

    use super::*;

    #[test]
    fn a_compositor_that_never_answers_is_hung_up_on() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("wayland-0");
        let listener = UnixListener::bind(&socket).unwrap();
        let error = match Client::connect(&socket, Duration::from_millis(300)) {
            Err(error) => error,
            Ok(_) => panic!("a silent compositor connected"),
        };
        assert!(error.contains("did not answer"), "{error}");
        let (mut accepted, _) = listener.accept().unwrap();
        accepted
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = Vec::new();
        // The registry request, then end of file: the socket was shut down.
        accepted.read_to_end(&mut request).unwrap();
        assert!(!request.is_empty());
    }
}
