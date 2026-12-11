//! xdg-desktop-portal (GNOME, KDE Plasma). A RemoteDesktop session with
//! ScreenCast monitors carries input and tells where the displays are: its
//! streams' PipeWire node ids are what absolute pointer motion is relative
//! to, and the PipeWire stream itself is never opened. Frames come from the
//! Screenshot portal, a few a second. The session's restore token, kept in
//! the state directory, starts later sessions without the desktop's dialog
//! on desktops that persist the grant.

mod clipboard;
mod keysym;
mod layout;
mod outputs;
mod remote;
mod shots;
mod token;

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ashpd::desktop::Session;
use ashpd::desktop::clipboard::Clipboard;
use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop};
use ashpd::desktop::screencast::{CursorMode, Screencast};
use ashpd::desktop::screenshot::ScreenshotProxy;
use tokio::sync::watch;
use zbus::DBusError;

use self::layout::Layout;
use self::outputs::{Output, Unsteady};
use self::remote::Active;
use self::shots::{PortalCapture, Shots};
use self::token::TokenStore;
use super::session::GraphicalSession;
use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::{Action, InputEvent};
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, PermissionKind, PermissionState};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
/// How long input, displays and a permission request wait for a session.
const SESSION_WAIT: Duration = Duration::from_secs(3);
/// How long the compositor has to list its outputs.
const OUTPUTS_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a stopping core waits for the session to close and a
/// screenshot in flight to land.
const CLOSE_LIMIT: Duration = Duration::from_millis(600);
/// How long a release waits for the old sessions' tasks, which work after
/// it waits for: past the longest chain of the portal's bounded calls a
/// retiring one makes (request, `Start`, request, withdrawal, `Close`), so
/// it only guards against a task that never ends.
const RELEASE_LIMIT: Duration = Duration::from_secs(6 * CALL_TIMEOUT.as_secs());

const LOST: &str = "The connection to the desktop portal was lost";
const STOPPING: &str = "Cogpit is stopping";
const PREVIOUS_CLOSING: &str =
    "The desktop's previous screen sharing session is still closing; try again in a moment";
/// Why a session or screenshot cut short by a release or a stop has no answer.
const CLOSING: &str = "screen sharing ended";
const ASK: &str = "Someone at this computer must allow remote control once: ask for permission, then approve the remote desktop dialog on its screen";
const WAITING: &str =
    "Waiting for someone at this computer to approve the remote desktop dialog on its screen";
const DECLINED: &str =
    "Remote control was declined on this computer. Ask again, and approve the dialog on its screen";
const STOPPED: &str = "Someone at this computer stopped remote control from the desktop";
const SCREENS_CHANGED: &str = "The screens on this computer changed since remote control was approved. Ask for permission again; someone at this computer may have to approve it";
const SCREENS_UNKNOWN: &str = "Cogpit cannot tell whether the screens remote control was approved for are still there. Ask for permission again to resume it";
const SCREENS_MOVED: &str = "The screens on this computer changed while remote control was starting. Ask for permission again to resume it";

/// `NotApplicable` when the desktop has no RemoteDesktop portal.
pub fn open(session: &GraphicalSession, context: &BackendContext) -> Opened {
    let Some(address) = session.dbus.clone() else {
        return Err(OpenError::NotApplicable(
            "no D-Bus session bus was found to reach its desktop portal".into(),
        ));
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .thread_name("screen-portal")
        .enable_all()
        .build()
        .map_err(|error| {
            OpenError::Unavailable(format!(
                "Could not start the desktop portal client: {error}"
            ))
        })?;
    let runtime = Runtime(Some(runtime));
    let handle = runtime.handle().clone();
    let tokens = TokenStore::new(context);
    let connect = Portal::connect(address, tokens, session.wayland.clone(), handle.clone());
    let connected =
        handle.block_on(async move { tokio::time::timeout(OPEN_TIMEOUT, connect).await });
    let portal = connected.map_err(|_| {
        OpenError::Unavailable("The desktop portal did not answer within 5 seconds".into())
    })??;
    Ok(Arc::new(PortalBackend {
        portal: Arc::new(portal),
        _runtime: runtime,
    }))
}

/// The portal client's own Tokio runtime: the D-Bus connection runs on it,
/// and the crate's threads block on it. Shut down without waiting, so the
/// backend can be dropped anywhere.
struct Runtime(Option<tokio::runtime::Runtime>);

impl Runtime {
    fn handle(&self) -> &tokio::runtime::Handle {
        self.0
            .as_ref()
            .expect("the runtime lives until drop")
            .handle()
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}

/// Whether `error` says our connection to the bus is gone, and with it
/// every session it opened.
fn broken(error: &ashpd::Error) -> bool {
    matches!(
        error,
        ashpd::Error::Zbus(zbus::Error::InputOutput(_))
            | ashpd::Error::Portal(ashpd::PortalError::ZBus(zbus::Error::InputOutput(_)))
    )
}

struct PortalBackend {
    portal: Arc<Portal>,
    _runtime: Runtime,
}

struct Portal {
    handle: tokio::runtime::Handle,
    remote: RemoteDesktop,
    screencast: Screencast,
    screenshot: ScreenshotProxy,
    clipboard: Option<Clipboard>,
    /// RemoteDesktop 2 and later take a persist mode and restore tokens.
    persists: bool,
    embedded_cursor: bool,
    tokens: TokenStore,
    /// The compositor's socket, for the outputs xdg-output describes.
    wayland: Option<PathBuf>,
    state: Mutex<State>,
    changed: Condvar,
    shots: Shots,
    offer: clipboard::Offer,
    /// Moves on when every session must end: sharing went off (release) or
    /// the core is stopping. A session ends when it moves past the one it
    /// started under.
    close: watch::Sender<u64>,
    /// The generation each session task still running started under.
    sessions: watch::Sender<Vec<u64>>,
}

struct State {
    phase: Phase,
    /// The latest session's monitors, kept when it closes: frames need no session.
    layout: Layout,
    /// Why there is no session.
    note: Option<Note>,
    /// Set when the connection to the portal broke (the crate then opens a
    /// new backend) or the core is stopping.
    lost: Option<String>,
    /// The last input.
    used: Instant,
    /// Bumped whenever the person withdraws the grant: a screenshot asked
    /// for before then is not shown.
    grant: u64,
    /// Someone asked for permission while a session was starting.
    asked: bool,
    /// Sessions taken out of use and being closed: none starts beside them.
    closing: Vec<Arc<Session<RemoteDesktop>>>,
    /// Sessions whose close the portal did not confirm: none starts while
    /// one stays open, and a start refused for it closes them again.
    unclosed: Vec<Arc<Session<RemoteDesktop>>>,
}

impl State {
    /// What the person allowed: a running session, or a `token` that brings
    /// one back and nothing since that says otherwise. Screen capture needs
    /// it as much as input does. A stop from the desktop ends what was
    /// running, not the approval: sharing started again restores from the token.
    fn granted(&self, token: bool) -> bool {
        match self.phase {
            Phase::Active(_) => true,
            Phase::Starting { asking: true } => false,
            _ => token && matches!(self.note, None | Some(Note::Stopped)),
        }
    }

    /// Whether frames may be shown now, and under which grant.
    fn allowed(&self, token: bool) -> Result<u64, ScreenError> {
        if let Some(reason) = &self.lost {
            return Err(ScreenError::Unavailable(reason.clone()));
        }
        if self.note == Some(Note::Stopped) {
            return Err(ScreenError::Stopped(STOPPED.into()));
        }
        if !self.granted(token) {
            return Err(ScreenError::Permission(Portal::prompt_reason(self)));
        }
        Ok(self.grant)
    }

    /// Whether a call that needs a session may start one from the `token`
    /// when none runs. Nothing starts while the desktop's stop is
    /// unreported ([`State::report_stop`]).
    fn may_start(&self, token: bool) -> Result<(), ScreenError> {
        match self.note {
            Some(Note::Stopped) => Err(ScreenError::Stopped(STOPPED.into())),
            Some(Note::Declined | Note::Paused(_)) => {
                Err(ScreenError::Permission(Portal::prompt_reason(self)))
            }
            _ if !token => Err(ScreenError::Permission(Portal::prompt_reason(self))),
            _ => Ok(()),
        }
    }

    /// Why input or the clipboard cannot go on before a session is looked
    /// at: the desktop's stop comes before a screenshot dialog (`asking`).
    fn held_back(&mut self, asking: bool) -> Result<(), ScreenError> {
        self.report_stop()?;
        if asking {
            return Err(ScreenError::Permission(shots::WAITING.into()));
        }
        Ok(())
    }

    /// The desktop's stop, reported once: the first request after it
    /// answers `Stopped`, which turns sharing off on the server, and clears
    /// it, so sharing turned back on works without a dialog.
    fn report_stop(&mut self) -> Result<(), ScreenError> {
        if self.clear_stop() {
            return Err(ScreenError::Stopped(STOPPED.into()));
        }
        Ok(())
    }

    /// Admits a capture under the grant now. The stop is reported here,
    /// under the lock the grant is read under, so one that lands meanwhile
    /// is reported by this request and not again by the next.
    fn admit(&mut self, token: bool) -> Result<u64, ScreenError> {
        self.report_stop()?;
        self.allowed(token)
    }

    /// A previous session is still being closed, or its close went
    /// unconfirmed.
    fn closing_previous(&self) -> bool {
        !self.closing.is_empty() || !self.unclosed.is_empty()
    }

    /// Takes `active` out of use under the lock it ends under, so nothing
    /// starts beside it before its close is confirmed.
    fn retire(&mut self, active: &Active) {
        self.phase = Phase::Idle;
        self.closing.push(Arc::clone(&active.session));
    }

    /// Clears the desktop's stop; true when there was one.
    fn clear_stop(&mut self) -> bool {
        let stopped = self.note == Some(Note::Stopped);
        if stopped {
            self.note = None;
        }
        stopped
    }

    /// Whether `active` is still the running session.
    fn runs(&self, active: &Arc<Active>) -> bool {
        matches!(&self.phase, Phase::Active(now) if Arc::ptr_eq(now, active))
    }

    /// A start ended without a session, `note` says why. True when it was
    /// one nobody asked for and someone asked meanwhile: theirs starts now,
    /// and the phase never shows idle in between.
    fn start_failed(&mut self, note: Note, requested: bool) -> bool {
        if std::mem::take(&mut self.asked) && !requested {
            return true;
        }
        self.phase = Phase::Idle;
        self.note = Some(note);
        false
    }
}

enum Phase {
    Idle,
    /// Waiting for the desktop; `asking` while a person answers its dialog.
    Starting {
        asking: bool,
    },
    Active(Arc<Active>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Note {
    Declined,
    /// The person stopped the session from the desktop: captures open then
    /// end with `Stopped`, no screenshot is taken and nothing restores until
    /// the next request reports it ([`State::report_stop`]) or permission is
    /// asked again.
    Stopped,
    /// The token may no longer restore without a dialog; only a request
    /// may try it.
    Paused(&'static str),
    Failed(String),
}

impl Note {
    fn reason(&self) -> String {
        match self {
            Self::Declined => DECLINED.into(),
            Self::Stopped => STOPPED.into(),
            Self::Paused(why) => (*why).into(),
            Self::Failed(why) => format!("Remote control could not start: {why}"),
        }
    }
}

impl Portal {
    async fn connect(
        address: String,
        tokens: TokenStore,
        wayland: Option<PathBuf>,
        handle: tokio::runtime::Handle,
    ) -> Result<Self, OpenError> {
        let connection = zbus::connection::Builder::address(address.as_str())
            .build()
            .await
            .map_err(|error| {
                OpenError::NotApplicable(format!(
                    "its session bus ({address}) refused a connection: {error}"
                ))
            })?;
        let Some(_) = version(&connection, "org.freedesktop.portal.RemoteDesktop").await? else {
            return Err(OpenError::NotApplicable(
                "its desktop portal has no RemoteDesktop interface".into(),
            ));
        };
        if version(&connection, "org.freedesktop.portal.ScreenCast")
            .await?
            .is_none()
        {
            return Err(OpenError::Unavailable(
                "This desktop's portal has no ScreenCast interface, which remote control needs to find its screens".into(),
            ));
        }
        if version(&connection, "org.freedesktop.portal.Screenshot")
            .await?
            .is_none()
        {
            return Err(OpenError::Unavailable(
                "This desktop's portal cannot take screenshots, which Cogpit needs to show its screen".into(),
            ));
        }
        let has_clipboard = version(&connection, "org.freedesktop.portal.Clipboard")
            .await?
            .is_some();

        let failed = |error: ashpd::Error| {
            OpenError::Unavailable(format!("The desktop portal failed: {error}"))
        };
        let remote = RemoteDesktop::with_connection(connection.clone())
            .await
            .map_err(failed)?;
        let devices = remote.available_device_types().await.map_err(failed)?;
        if !devices.contains(DeviceType::KEYBOARD | DeviceType::POINTER) {
            return Err(OpenError::Unavailable(
                "This desktop's remote desktop portal cannot drive both the keyboard and the pointer".into(),
            ));
        }
        let screencast = Screencast::with_connection(connection.clone())
            .await
            .map_err(failed)?;
        let embedded_cursor = screencast
            .available_cursor_modes()
            .await
            .is_ok_and(|modes| modes.contains(CursorMode::EMBEDDED));
        let screenshot = ScreenshotProxy::with_connection(connection.clone())
            .await
            .map_err(failed)?;
        let clipboard = match has_clipboard {
            true => Some(
                Clipboard::with_connection(connection.clone())
                    .await
                    .map_err(failed)?,
            ),
            false => None,
        };
        tracing::info!(
            remote_desktop = remote.version(),
            screencast = screencast.version(),
            screenshot = screenshot.version(),
            clipboard = has_clipboard,
            "desktop portal found"
        );
        Ok(Self {
            handle,
            persists: remote.version() >= 2,
            remote,
            screencast,
            screenshot,
            clipboard,
            embedded_cursor,
            tokens,
            wayland,
            state: Mutex::new(State {
                phase: Phase::Idle,
                layout: Layout::default(),
                note: None,
                lost: None,
                used: Instant::now(),
                grant: 0,
                asked: false,
                closing: Vec::new(),
                unclosed: Vec::new(),
            }),
            changed: Condvar::new(),
            shots: Shots::default(),
            offer: clipboard::Offer::default(),
            close: watch::Sender::new(0),
            sessions: watch::Sender::new(Vec::new()),
        })
    }

    /// The sessions' generation now.
    fn generation(&self) -> u64 {
        *self.close.borrow()
    }

    /// Whether what started under `generation` must end.
    fn ending(&self, generation: u64) -> bool {
        self.generation() != generation
    }

    async fn ended(&self, generation: u64) {
        let _ = self
            .close
            .subscribe()
            .wait_for(|now| *now != generation)
            .await;
    }

    /// Ends every session and screenshot demand so far, making `change`
    /// in the same step, under the lock sessions start and screenshots are
    /// wanted under: a session running closes, a start still waiting
    /// withdraws (taking its dialog down), and a later one is untouched.
    /// Waits until `deadline` for the ended sessions.
    fn end_sessions(&self, deadline: Instant, change: impl FnOnce(&mut State)) {
        let ended = {
            let mut state = self.lock();
            change(&mut state);
            self.next_generation()
        };
        self.changed.notify_all();
        let mut sessions = self.sessions.subscribe();
        let closed = self.handle.block_on(async {
            let gone = sessions.wait_for(|running| running.iter().all(|&started| started > ended));
            tokio::time::timeout_at(deadline.into(), gone).await
        });
        if closed.is_err() {
            tracing::warn!("the portal session was still closing");
        }
    }

    /// Sharing went off: the session ends, so GNOME stops showing it as
    /// shared, and a stop from the desktop, which sharing going off has
    /// honoured, is forgotten. The layout goes with the session, so the
    /// next request restores one from the token.
    fn release(&self) {
        self.end_sessions(Instant::now() + RELEASE_LIMIT, |state| {
            state.clear_stop();
            state.layout = Layout::default();
        });
    }

    /// The core is stopping: nothing starts, the session ends, and a
    /// screenshot in flight lands, so the desktop does not go on serving a
    /// client that is gone.
    fn shutdown(&self) {
        let deadline = Instant::now() + CLOSE_LIMIT;
        self.end_sessions(deadline, |state| state.lost = Some(STOPPING.into()));
        self.shots.settle(deadline);
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn update(&self, change: impl FnOnce(&mut State)) {
        change(&mut self.lock());
        self.changed.notify_all();
    }

    fn layout(&self) -> Layout {
        self.lock().layout.clone()
    }

    /// Runs `work` on the portal's runtime from one of the crate's threads.
    fn block_on<T>(
        &self,
        limit: Duration,
        work: impl Future<Output = Result<T, ScreenError>>,
    ) -> Result<T, ScreenError> {
        self.handle
            .block_on(async move { tokio::time::timeout(limit, work).await })
            .unwrap_or_else(|_| {
                Err(ScreenError::Other(
                    "The desktop portal did not answer in time".into(),
                ))
            })
    }

    /// An error from the portal as the crate reports it. A broken connection
    /// also marks the backend lost.
    fn failed(&self, error: ashpd::Error) -> ScreenError {
        if broken(&error) {
            self.update(|state| state.lost = Some(LOST.into()));
            return ScreenError::Unavailable(LOST.into());
        }
        match error {
            ashpd::Error::Portal(ashpd::PortalError::NotAllowed(why)) => {
                ScreenError::Permission(format!("The desktop portal refused: {why}"))
            }
            error => ScreenError::Other(format!("The desktop portal failed: {error}")),
        }
    }

    fn prompt_reason(state: &State) -> String {
        match (&state.phase, &state.note) {
            (Phase::Starting { .. }, _) => WAITING.into(),
            (_, Some(note)) => note.reason(),
            _ => ASK.into(),
        }
    }

    /// The outputs, read off the runtime's worker.
    async fn outputs(&self) -> Option<Vec<Output>> {
        let socket = self.wayland.clone()?;
        off_worker(move || outputs::read(&socket, OUTPUTS_TIMEOUT))
            .await
            .ok()
    }

    /// Runs `work` while watching the outputs: the outputs it ran under, or
    /// why they are not known. What `generation` started does not wait for
    /// them once it must end.
    async fn steady<T>(
        &self,
        work: impl Future<Output = T>,
        generation: u64,
    ) -> (T, Result<Vec<Output>, Unsteady>) {
        let socket = self.wayland.clone();
        let watch = match socket {
            Some(socket) => {
                self.unless_ended(
                    generation,
                    off_worker(move || outputs::Watch::start(&socket, OUTPUTS_TIMEOUT)),
                )
                .await
            }
            None => Err(Unsteady::Unread("no Wayland compositor was found".into())),
        };
        let done = work.await;
        let outputs = match watch {
            Ok(watch) => {
                self.unless_ended(
                    generation,
                    off_worker(move || watch.finish(OUTPUTS_TIMEOUT)),
                )
                .await
            }
            Err(unsteady) => Err(unsteady),
        };
        (done, outputs)
    }

    /// `read`, unless what `generation` started must end first.
    async fn unless_ended<T>(
        &self,
        generation: u64,
        read: impl Future<Output = Result<T, Unsteady>>,
    ) -> Result<T, Unsteady> {
        tokio::select! {
            biased;
            () = self.ended(generation) => Err(Unsteady::Unread(CLOSING.into())),
            read = read => read,
        }
    }

    /// Whether frames may be shown now, and under which grant.
    fn allowed(&self) -> Result<u64, ScreenError> {
        self.lock().allowed(self.tokens.exists())
    }

    /// Whether frames may still be shown to a capture opened under `grant`:
    /// one open when the desktop stopped the session ends.
    fn showing(&self, grant: u64) -> Result<(), ScreenError> {
        let state = self.lock();
        if state.grant != grant {
            return Err(ScreenError::Stopped(STOPPED.into()));
        }
        state.allowed(self.tokens.exists()).map(|_| ())
    }

    fn status(&self) -> BackendStatus {
        let state = self.lock();
        if let Some(reason) = &state.lost {
            return BackendStatus::unavailable(reason.clone());
        }
        let clipboard = match &state.phase {
            Phase::Active(active) => active.clipboard,
            _ => self.clipboard.is_some(),
        };
        // Nothing starts until it closes, whatever else holds sharing up.
        let closing = state
            .closing_previous()
            .then(|| PREVIOUS_CLOSING.to_string());
        if !state.granted(self.tokens.exists()) {
            return BackendStatus {
                available: true,
                reason: closing.or_else(|| Some(Self::prompt_reason(&state))),
                capture: PermissionState::Prompt,
                input: PermissionState::Prompt,
                clipboard,
            };
        }
        let stopped = (state.note == Some(Note::Stopped)).then(|| STOPPED.to_string());
        let (capture, blocked) = match self.shots.blocked() {
            Some((capture, reason)) => (capture, Some(reason.into())),
            None => (PermissionState::Granted, None),
        };
        BackendStatus {
            available: true,
            reason: closing.or(blocked).or(stopped),
            capture,
            input: PermissionState::Granted,
            clipboard,
        }
    }

    /// The running session, starting one from the restore token if there is
    /// none. Never asks the person: that is [`Portal::request`]'s job.
    /// `using` marks it in use, under the lock the idle close decides under.
    fn session(self: &Arc<Self>, wait: Duration, using: bool) -> Result<Arc<Active>, ScreenError> {
        let deadline = Instant::now() + wait;
        let mut started = false;
        let mut state = self.lock();
        // Read under the lock sharing ends under: a caller that was waiting
        // when it ended starts nothing after.
        let generation = self.generation();
        loop {
            if let Some(reason) = &state.lost {
                return Err(ScreenError::Unavailable(reason.clone()));
            }
            if self.ending(generation) {
                return Err(ScreenError::Unavailable(CLOSING.into()));
            }
            match &state.phase {
                Phase::Active(active) => {
                    let active = Arc::clone(active);
                    if using {
                        state.used = Instant::now();
                    }
                    return Ok(active);
                }
                Phase::Starting { asking: true } => {
                    return Err(ScreenError::Permission(WAITING.into()));
                }
                Phase::Starting { asking: false } => {}
                Phase::Idle => {
                    if started && state.closing_previous() {
                        return Err(ScreenError::Unavailable(PREVIOUS_CLOSING.into()));
                    }
                    if started {
                        return Err(ScreenError::Permission(Self::prompt_reason(&state)));
                    }
                    // Input and the clipboard report a stop that landed
                    // after their first look; status only reads it.
                    if using {
                        state.report_stop()?;
                    }
                    state.may_start(self.tokens.exists())?;
                    // One being closed now usually is in a moment.
                    if state.closing.is_empty() {
                        self.start_session(&mut state, false)?;
                        started = true;
                    }
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                if state.closing_previous() {
                    return Err(ScreenError::Unavailable(PREVIOUS_CLOSING.into()));
                }
                return Err(ScreenError::Permission(WAITING.into()));
            }
            state = self
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    /// Asks the desktop for a session (its dialog, unless the restore token
    /// still holds) and screenshots, then waits briefly for an answer.
    fn request(self: &Arc<Self>) -> BackendStatus {
        {
            let mut state = self.lock();
            if state.lost.is_none() {
                state.clear_stop();
                self.shots.retry();
                match state.phase {
                    Phase::Active(_) => {
                        drop(state);
                        self.want_shots(self.generation());
                    }
                    // Refused while a previous close is unanswered: the
                    // status after says so.
                    Phase::Idle => {
                        let _ = self.start_session(&mut state, true);
                    }
                    Phase::Starting { .. } => state.asked = true,
                }
            }
        }
        let deadline = Instant::now() + SESSION_WAIT;
        let mut state = self.lock();
        while matches!(state.phase, Phase::Starting { .. }) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            state = self
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        drop(state);
        self.status()
    }

    /// The displays requests find: with no layout kept, a session is
    /// restored from the token to learn them.
    fn displays(self: &Arc<Self>) -> Result<Vec<DisplayInfo>, ScreenError> {
        if self.layout().is_empty() {
            self.session(SESSION_WAIT, false)?;
        }
        Ok(self.known_displays())
    }

    /// The kept layout's displays, starting nothing: none before a session.
    fn known_displays(&self) -> Vec<DisplayInfo> {
        self.layout().displays(self.shots.scale().unwrap_or(1.0))
    }

    /// The running session for input or the clipboard, unless a screenshot
    /// dialog holds the portal up.
    fn ready_session(self: &Arc<Self>) -> Result<Arc<Active>, ScreenError> {
        let asking = self.shots.asking();
        self.lock().held_back(asking)?;
        self.session(SESSION_WAIT, true)
    }

    fn inject(self: &Arc<Self>, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        // A session's devices let go of everything when it ends: with none
        // running, letting go opens nothing and reports no stop.
        let lets_go = matches!(
            event,
            InputEvent::Key {
                action: Action::Up,
                ..
            } | InputEvent::Button {
                action: Action::Up,
                ..
            }
        );
        if lets_go && !matches!(self.lock().phase, Phase::Active(_)) {
            return Ok(());
        }
        let active = self.ready_session()?;
        let monitor = self
            .layout()
            .monitor(display)
            .cloned()
            .ok_or_else(|| ScreenError::DisplayNotFound(display.into()))?;
        // Text is two calls a character.
        let limit = match event {
            InputEvent::Text { text } => CALL_TIMEOUT * (1 + text.chars().count() as u32 / 500),
            _ => CALL_TIMEOUT,
        };
        self.block_on(limit, async {
            self.send(&active.session, &monitor, event)
                .await
                .map_err(|error| self.failed(error))
        })
    }
}

/// Talks to the compositor about its outputs off the runtime's worker.
async fn off_worker<T: Send + 'static>(
    talk: impl FnOnce() -> Result<T, Unsteady> + Send + 'static,
) -> Result<T, Unsteady> {
    tokio::task::spawn_blocking(talk)
        .await
        .unwrap_or_else(|error| Err(Unsteady::Unread(error.to_string())))
        .inspect_err(|error| tracing::debug!(%error, "xdg-output outputs not known"))
}

/// The `version` property of a portal interface, or `None` when the portal
/// lacks the interface.
async fn version(connection: &zbus::Connection, interface: &str) -> Result<Option<u32>, OpenError> {
    let reply = connection
        .call_method(
            Some(DESTINATION),
            PATH,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(interface, "version"),
        )
        .await;
    let error = match reply {
        Ok(message) => {
            let version = message
                .body()
                .deserialize::<zbus::wire::OwnedVariant>()
                .ok()
                .and_then(|variant| u32::try_from(variant).ok());
            return Ok(Some(version.unwrap_or(1)));
        }
        Err(error) => error,
    };
    let name = match &error {
        zbus::Error::MethodError(name, _, _) => name.as_str().to_owned(),
        zbus::Error::FDO(error) => error.name().as_str().to_owned(),
        _ => String::new(),
    };
    match name.as_str() {
        "org.freedesktop.DBus.Error.ServiceUnknown"
        | "org.freedesktop.DBus.Error.NameHasNoOwner" => Err(OpenError::NotApplicable(
            "no xdg-desktop-portal answers on its session bus".into(),
        )),
        "org.freedesktop.DBus.Error.InvalidArgs"
        | "org.freedesktop.DBus.Error.UnknownInterface"
        | "org.freedesktop.DBus.Error.UnknownProperty" => Ok(None),
        _ => Err(OpenError::Unavailable(format!(
            "The desktop portal did not say what it offers: {error}"
        ))),
    }
}

impl Backend for PortalBackend {
    fn name(&self) -> &'static str {
        "portal"
    }

    fn status(&self) -> BackendStatus {
        self.portal.status()
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        self.portal.displays()
    }

    fn known_displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        Ok(self.portal.known_displays())
    }

    fn open_capture(
        &self,
        display: &str,
        _options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        if !self
            .portal
            .displays()?
            .iter()
            .any(|candidate| candidate.id == display)
        {
            return Err(ScreenError::DisplayNotFound(display.into()));
        }
        let (grant, generation) = {
            let mut state = self.portal.lock();
            (
                state.admit(self.portal.tokens.exists())?,
                self.portal.generation(),
            )
        };
        Ok(Box::new(PortalCapture::new(
            &self.portal,
            display,
            grant,
            generation,
        )))
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        self.portal.inject(display, event)
    }

    fn request_permission(&self, _kind: PermissionKind) -> Result<BackendStatus, ScreenError> {
        Ok(self.portal.request())
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        self.portal.clipboard_get()
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        self.portal.clipboard_set(text)
    }

    fn shutdown(&self) {
        self.portal.shutdown();
    }

    fn release(&self) {
        self.portal.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(phase: Phase, note: Option<Note>) -> State {
        State {
            phase,
            layout: Layout::default(),
            note,
            lost: None,
            used: Instant::now(),
            grant: 0,
            asked: false,
            closing: Vec::new(),
            unclosed: Vec::new(),
        }
    }

    #[test]
    fn a_saved_approval_grants_until_the_person_withdraws_it() {
        assert!(state(Phase::Idle, None).granted(true));
        assert!(state(Phase::Starting { asking: false }, None).granted(true));
        assert!(!state(Phase::Idle, None).granted(false));
        // Refused in the desktop's dialog.
        assert!(!state(Phase::Idle, Some(Note::Declined)).granted(true));
        assert!(!state(Phase::Idle, Some(Note::Failed("x".into()))).granted(true));
        assert!(!state(Phase::Starting { asking: true }, None).granted(true));
    }

    #[test]
    fn the_desktops_stop_is_reported_once_then_sharing_works_again() {
        let mut stopped = state(Phase::Idle, Some(Note::Stopped));
        stopped.grant = 1;
        // Until a request reports it, no screenshot is taken and status
        // starts no session; the approval itself still holds.
        assert!(matches!(
            stopped.may_start(true),
            Err(ScreenError::Stopped(_))
        ));
        assert!(matches!(
            stopped.allowed(true),
            Err(ScreenError::Stopped(_))
        ));
        assert!(stopped.granted(true));
        // The first request answers `Stopped`; the next ones work, from the token.
        assert!(matches!(
            stopped.report_stop(),
            Err(ScreenError::Stopped(_))
        ));
        assert!(stopped.report_stop().is_ok());
        assert!(stopped.may_start(true).is_ok());
        assert_eq!(stopped.allowed(true).unwrap(), 1);
        // A capture is admitted under the same lock it reports the stop under.
        let mut stopped = state(Phase::Idle, Some(Note::Stopped));
        stopped.grant = 2;
        assert!(matches!(stopped.admit(true), Err(ScreenError::Stopped(_))));
        assert_eq!(stopped.admit(true).unwrap(), 2);
        // Input reports the stop before a screenshot dialog that waits.
        let mut stopped = state(Phase::Idle, Some(Note::Stopped));
        assert!(matches!(
            stopped.held_back(true),
            Err(ScreenError::Stopped(_))
        ));
        assert!(matches!(
            stopped.held_back(true),
            Err(ScreenError::Permission(_))
        ));
        assert!(stopped.held_back(false).is_ok());
        // A person asking again clears it without a report.
        let mut stopped = state(Phase::Idle, Some(Note::Stopped));
        assert!(stopped.clear_stop());
        assert!(stopped.report_stop().is_ok());
        // Other reasons not to restore are neither reported nor cleared.
        let mut declined = state(Phase::Idle, Some(Note::Declined));
        assert!(declined.report_stop().is_ok());
        assert!(!declined.clear_stop());
        assert!(matches!(
            declined.may_start(true),
            Err(ScreenError::Permission(_))
        ));
    }

    #[test]
    fn a_request_made_while_a_restore_starts_goes_on_when_it_fails() {
        let paused = || Note::Paused(SCREENS_CHANGED);
        let mut restoring = state(Phase::Starting { asking: false }, None);
        restoring.asked = true;
        assert!(restoring.start_failed(paused(), false));
        assert!(matches!(restoring.phase, Phase::Starting { .. }));
        assert_eq!((restoring.note, restoring.asked), (None, false));

        // Nobody asked: the restore just stops, and says why.
        let mut unasked = state(Phase::Starting { asking: false }, None);
        assert!(!unasked.start_failed(paused(), false));
        assert!(matches!(unasked.phase, Phase::Idle));
        assert_eq!(unasked.note, Some(paused()));

        // A request that fails is not retried by another made meanwhile.
        let mut requested = state(Phase::Starting { asking: true }, None);
        requested.asked = true;
        assert!(!requested.start_failed(Note::Declined, true));
        assert!(matches!(requested.phase, Phase::Idle));
        assert!(!requested.asked);
    }
}
