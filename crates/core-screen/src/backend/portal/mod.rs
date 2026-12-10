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
mod remote;
mod shots;
mod token;

use std::future::Future;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ashpd::desktop::clipboard::Clipboard;
use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop};
use ashpd::desktop::screencast::{CursorMode, Screencast};
use ashpd::desktop::screenshot::ScreenshotProxy;
use zbus::DBusError;

use self::layout::Layout;
use self::remote::Active;
use self::shots::{PortalCapture, Shots};
use self::token::TokenStore;
use super::session::GraphicalSession;
use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::InputEvent;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, PermissionKind, PermissionState};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
/// How long input, displays and a permission request wait for a session.
const SESSION_WAIT: Duration = Duration::from_secs(3);

const LOST: &str = "The connection to the desktop portal was lost";
const ASK: &str = "Someone at this computer must allow remote control once: ask for permission, then approve the remote desktop dialog on its screen";
const WAITING: &str =
    "Waiting for someone at this computer to approve the remote desktop dialog on its screen";
const DECLINED: &str =
    "Remote control was declined on this computer. Ask again, and approve the dialog on its screen";
const STOPPED: &str =
    "Remote control was stopped on this computer. Ask for permission again to resume it";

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
    let connect = Portal::connect(address, tokens, handle.clone());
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
    state: Mutex<State>,
    changed: Condvar,
    shots: Shots,
    offer: clipboard::Offer,
}

struct State {
    phase: Phase,
    /// The latest session's monitors, kept when it closes: frames need no session.
    layout: Layout,
    /// Why there is no session.
    note: Option<Note>,
    /// Set when the connection to the portal broke; the crate then opens a new backend.
    lost: Option<String>,
    /// The last input.
    used: Instant,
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
    /// The desktop or the person closed the session.
    Stopped,
    Failed(String),
}

impl Note {
    fn reason(&self) -> String {
        match self {
            Self::Declined => DECLINED.into(),
            Self::Stopped => STOPPED.into(),
            Self::Failed(why) => format!("Remote control could not start: {why}"),
        }
    }
}

impl Portal {
    async fn connect(
        address: String,
        tokens: TokenStore,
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
            state: Mutex::new(State {
                phase: Phase::Idle,
                layout: Layout::default(),
                note: None,
                lost: None,
                used: Instant::now(),
            }),
            changed: Condvar::new(),
            shots: Shots::default(),
            offer: clipboard::Offer::default(),
        })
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
        let broken = matches!(
            &error,
            ashpd::Error::Zbus(zbus::Error::InputOutput(_))
                | ashpd::Error::Portal(ashpd::PortalError::ZBus(zbus::Error::InputOutput(_)))
        );
        if broken {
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

    fn status(&self) -> BackendStatus {
        let state = self.lock();
        if let Some(reason) = &state.lost {
            return BackendStatus::unavailable(reason.clone());
        }
        let clipboard = match &state.phase {
            Phase::Active(active) => active.clipboard,
            _ => self.clipboard.is_some(),
        };
        let granted = matches!(state.phase, Phase::Active(_))
            || (!matches!(state.phase, Phase::Starting { .. })
                && !matches!(state.note, Some(Note::Declined | Note::Stopped))
                && self.tokens.exists());
        if !granted {
            return BackendStatus {
                available: true,
                reason: Some(Self::prompt_reason(&state)),
                capture: PermissionState::Prompt,
                input: PermissionState::Prompt,
                clipboard,
            };
        }
        let (capture, reason) = match self.shots.blocked() {
            Some((capture, reason)) => (capture, Some(reason.into())),
            None => (PermissionState::Granted, None),
        };
        BackendStatus {
            available: true,
            reason,
            capture,
            input: PermissionState::Granted,
            clipboard,
        }
    }

    /// The running session, starting one from the restore token if there is
    /// none. Never asks the person: that is [`Portal::request`]'s job.
    fn session(self: &Arc<Self>, wait: Duration) -> Result<Arc<Active>, ScreenError> {
        let deadline = Instant::now() + wait;
        let mut started = false;
        let mut state = self.lock();
        loop {
            if let Some(reason) = &state.lost {
                return Err(ScreenError::Unavailable(reason.clone()));
            }
            match &state.phase {
                Phase::Active(active) => return Ok(Arc::clone(active)),
                Phase::Starting { asking: true } => {
                    return Err(ScreenError::Permission(WAITING.into()));
                }
                Phase::Starting { asking: false } => {}
                Phase::Idle => {
                    let stopped = matches!(state.note, Some(Note::Declined | Note::Stopped));
                    if started || stopped || !self.tokens.exists() {
                        return Err(ScreenError::Permission(Self::prompt_reason(&state)));
                    }
                    started = true;
                    self.start_session(&mut state.phase, false);
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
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
                if matches!(state.phase, Phase::Idle) {
                    state.note = None;
                }
                self.shots.retry();
                if matches!(state.phase, Phase::Active(_)) {
                    drop(state);
                    self.want_shots();
                } else {
                    let asking = !self.tokens.exists();
                    self.start_session(&mut state.phase, asking);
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

    fn displays(self: &Arc<Self>) -> Result<Vec<DisplayInfo>, ScreenError> {
        let mut layout = self.layout();
        if layout.is_empty() {
            self.session(SESSION_WAIT)?;
            layout = self.layout();
        }
        let scale = self
            .shots
            .size()
            .map_or(1.0, |(width, height)| layout.scale(width, height));
        Ok(layout.displays(scale))
    }

    /// The running session, unless a screenshot dialog holds the portal up.
    fn ready_session(self: &Arc<Self>) -> Result<Arc<Active>, ScreenError> {
        if self.shots.asking() {
            return Err(ScreenError::Permission(shots::WAITING.into()));
        }
        self.session(SESSION_WAIT)
    }

    fn inject(self: &Arc<Self>, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        let active = self.ready_session()?;
        let monitor = self
            .layout()
            .monitor(display)
            .cloned()
            .ok_or_else(|| ScreenError::DisplayNotFound(display.into()))?;
        self.lock().used = Instant::now();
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
        Ok(Box::new(PortalCapture::new(&self.portal, display)))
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
}
