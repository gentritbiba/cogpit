//! The RemoteDesktop session and the input sent through it. A session starts
//! when the person is asked (the desktop's dialog) or, once they approved
//! it, from the restore token without a dialog. It closes after a while
//! without input when the token can bring it back.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use ashpd::desktop::remote_desktop::{
    Axis, DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions, SelectedDevices,
};
use ashpd::desktop::screencast::{CursorMode, SelectSourcesOptions, SourceType};
use ashpd::desktop::{PersistMode, Response, Session};
use futures_util::{Stream, StreamExt};
use zbus::OwnedObjectPath;
use zbus::Variant;

use super::keysym::keysym;
use super::layout::{Layout, Monitor, StreamFacts};
use super::outputs::Unsteady;
use super::token::Saved;
use super::{
    CALL_TIMEOUT, CLOSING, DESTINATION, Note, PREVIOUS_CLOSING, Phase, Portal, SCREENS_CHANGED,
    SCREENS_MOVED, SCREENS_UNKNOWN, State,
};
use crate::error::ScreenError;
use crate::input::{Action, Button, InputEvent};

/// How often an active session checks whether it went idle.
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// A session with a restore token closes after this long without input.
const IDLE_CLOSE: Duration = Duration::from_secs(300);
/// A restore that takes longer than this is showing the person the dialog:
/// the token no longer stands in for it.
const RESTORE_LIMIT: Duration = Duration::from_secs(3);
const RESTORE_FAILED: &str = "the saved approval no longer works on this computer";
const APPROVAL_UNKNOWN: &str = "Cogpit cannot check that the saved approval still holds on this computer. Ask for permission again to resume remote control";
const SCREENS_GONE: &str = "The screens remote control was approved for are gone. Ask for permission again to choose others";
const PERMISSION_STORE: &str = "org.freedesktop.impl.portal.PermissionStore";
const PERMISSION_STORE_PATH: &str = "/org/freedesktop/impl/portal/PermissionStore";

pub(super) struct Active {
    pub session: Arc<Session<RemoteDesktop>>,
    pub clipboard: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Ended {
    /// It never started; the note says why.
    NotStarted,
    /// Start again as a request: a requested restore brought back no
    /// screen, or someone asked while one nobody asked for was starting.
    AskAgain,
    /// Closed by the desktop or the person, from its sharing indicator.
    Desktop,
    /// Closed by us after a while without input.
    Idle,
    /// Sharing went off or the core is stopping: closed by us, or never
    /// opened.
    Closed,
    /// The connection to the portal is gone.
    Lost,
}

impl Portal {
    /// Starts a session unless one is running or starting. Only a
    /// `requested` one may wait for the person in the desktop's dialog.
    /// Refused while a previous session's close is unanswered, which it
    /// closes again. The caller holds the state lock.
    pub(super) fn start_session(
        self: &Arc<Self>,
        state: &mut State,
        requested: bool,
    ) -> Result<(), ScreenError> {
        if !matches!(state.phase, Phase::Idle) {
            return Ok(());
        }
        if state.closing_previous() {
            self.reclose(state);
            return Err(ScreenError::Unavailable(PREVIOUS_CLOSING.into()));
        }
        state.phase = Phase::Starting {
            asking: requested && !self.tokens.exists(),
        };
        let generation = self.generation();
        self.sessions
            .send_modify(|running| running.push(generation));
        let portal = Arc::clone(self);
        self.handle.spawn(async move {
            let mut requested = requested;
            while portal.run_session(requested, generation).await == Ended::AskAgain {
                if portal.ending(generation) {
                    portal.cut_short();
                    break;
                }
                requested = true;
                let asking = !portal.tokens.exists();
                portal.update(|state| state.phase = Phase::Starting { asking });
            }
            portal.sessions.send_modify(|running| {
                if let Some(at) = running.iter().position(|&started| started == generation) {
                    running.swap_remove(at);
                }
            });
        });
        Ok(())
    }

    async fn run_session(self: &Arc<Self>, requested: bool, generation: u64) -> Ended {
        if !requested {
            let restore = tokio::select! {
                restore = self.may_restore() => restore,
                () = self.ended(generation) => return self.cut_short(),
            };
            if let Err(note) = restore {
                return self.give_up(note, requested);
            }
        }
        let clipboard = self.clipboard_signals().await;
        if self.ending(generation) {
            return self.cut_short();
        }
        // A close that went unanswered since this start was admitted.
        {
            let mut state = self.lock();
            if state.closing_previous() {
                self.reclose(&mut state);
                drop(state);
                return self.cut_short();
            }
        }
        let session = match quick(self.remote.create_session(Default::default())).await {
            Ok(session) => Arc::new(session),
            Err(error) => return self.give_up(self.note(error), requested),
        };
        let closed = match quick(session.receive_closed()).await {
            Ok(closed) => closed,
            Err(error) => {
                self.close(&session).await;
                return self.give_up(self.note(error), requested);
            }
        };
        let mut closed = std::pin::pin!(closed);
        let started = self
            .start(&session, requested, &mut closed, generation)
            .await;
        let (layout, clipboard_enabled) = match started {
            Ok(started) => started,
            Err(_) if self.ending(generation) => return self.cut_short(),
            // The saved choice named only screens that are gone: ask instead.
            Err(Note::Paused(why)) if requested && why == SCREENS_GONE => return Ended::AskAgain,
            Err(note) => return self.give_up(note, requested),
        };
        let active = Arc::new(Active {
            session: Arc::clone(&session),
            clipboard: clipboard_enabled && clipboard.is_some(),
        });
        // Published under the lock sharing ends under: one ended meanwhile
        // never shows as running, nor brings back the layout it cleared.
        let mut published = false;
        self.update(|state| {
            if self.ending(generation) {
                return;
            }
            published = true;
            state.phase = Phase::Active(Arc::clone(&active));
            state.layout = layout;
            state.note = None;
            state.used = Instant::now();
            state.asked = false;
        });
        if !published {
            self.close(&session).await;
            return self.cut_short();
        }
        tracing::info!(clipboard = active.clipboard, "portal session started");
        // The first screenshot sizes the displays, and asks for screenshots
        // while the person who approved the session is still there.
        self.want_shots(generation);

        let ended = tokio::select! {
            signal = closed.next() => match signal {
                Some(_) => Ended::Desktop,
                None => Ended::Lost,
            },
            () = self.idle(&active) => Ended::Idle,
            () = self.ended(generation) => Ended::Closed,
            () = self.serve_clipboard(&active, clipboard) => unreachable!("serving never ends"),
        };
        tracing::info!(?ended, "portal session ended");
        // Under the state lock a set settles under: one in flight now
        // finds the session gone and offers nothing.
        self.update(|state| {
            // Retired already when it went idle.
            if ended == Ended::Closed && state.runs(&active) {
                state.retire(&active);
            } else if state.runs(&active) {
                state.phase = Phase::Idle;
            }
            self.offer.clear();
            match ended {
                // Sharing ended meanwhile, which honours the stop: it is
                // not reported after.
                Ended::Desktop if self.ending(generation) => {}
                Ended::Desktop => {
                    state.note = Some(Note::Stopped);
                    state.grant += 1;
                    self.shots.withdraw(state.grant);
                }
                Ended::Lost => state.lost = Some(super::LOST.into()),
                _ => {}
            }
        });
        if matches!(ended, Ended::Idle | Ended::Closed) {
            self.close(&active.session).await;
        }
        ended
    }

    /// Retires `active` once it has had no input for [`IDLE_CLOSE`], offers
    /// no clipboard text, and a restore token can start the next one
    /// without asking. Decided under the state lock that input takes the
    /// session under, so no input is under way when it resolves.
    async fn idle(&self, active: &Arc<Active>) {
        loop {
            tokio::time::sleep(IDLE_CHECK).await;
            let mut state = self.lock();
            let idle = state.used.elapsed() >= IDLE_CLOSE && !self.offer.offering();
            if state.runs(active) && idle && self.tokens.exists() {
                state.retire(active);
                drop(state);
                self.changed.notify_all();
                return;
            }
        }
    }

    /// Closes `session`, which stays in [`State::unclosed`] until the
    /// portal confirms it: by closing it, or by having no such session. On
    /// a broken connection, closing the connection ends it, and only then
    /// is the backend lost (and replaced): the bus ends a connection's
    /// sessions with it, which a failed write alone may not.
    async fn close(&self, session: &Arc<Session<RemoteDesktop>>) {
        let closed = match quick(session.close()).await {
            Ok(()) => true,
            Err(error) if gone(&error) => true,
            Err(error) if super::broken(&error) => {
                let connection = self.remote.connection().clone();
                let ended = quick(async { Ok(connection.close().await?) }).await.is_ok();
                if ended {
                    self.failed(error);
                }
                ended
            }
            Err(error) => {
                tracing::warn!(%error, "the portal did not confirm closing a session");
                false
            }
        };
        self.update(|state| {
            state.closing.retain(|open| !Arc::ptr_eq(open, session));
            if !closed {
                state.unclosed.push(Arc::clone(session));
            }
        });
    }

    /// Closes again, in the background, the sessions whose close went
    /// unconfirmed. The caller holds the state lock.
    pub(super) fn reclose(self: &Arc<Self>, state: &mut State) {
        let unclosed = std::mem::take(&mut state.unclosed);
        if unclosed.is_empty() {
            return;
        }
        state.closing.extend(unclosed.iter().cloned());
        let portal = Arc::clone(self);
        self.handle.spawn(async move {
            for session in &unclosed {
                portal.close(session).await;
            }
        });
    }

    /// A restore nobody asked for must not show the dialog, so it starts
    /// only while the portal keeps the approval and the outputs it was for
    /// are all still there. The [`RESTORE_LIMIT`] close guards the rest.
    async fn may_restore(&self) -> Result<(), Note> {
        let Some(saved) = self.tokens.load() else {
            return Err(Note::Failed(RESTORE_FAILED.into()));
        };
        match self.kept(&saved.token).await {
            Ok(true) => {}
            Ok(false) => {
                self.tokens.store(None);
                return Err(Note::Failed(RESTORE_FAILED.into()));
            }
            Err(error) => {
                tracing::debug!(%error, "could not look the restore token up");
                return Err(Note::Paused(APPROVAL_UNKNOWN));
            }
        }
        // Saved without every shared output named: nothing to check against.
        if saved.outputs.is_empty() {
            return Err(Note::Paused(SCREENS_UNKNOWN));
        }
        let Some(outputs) = self.outputs().await else {
            return Err(Note::Paused(SCREENS_UNKNOWN));
        };
        let there = |id| outputs.iter().any(|output| &output.id == id);
        if saved.outputs.iter().all(there) {
            Ok(())
        } else {
            Err(Note::Paused(SCREENS_CHANGED))
        }
    }

    /// Whether xdg-desktop-portal's permission store still keeps `token`'s
    /// approval: the portal shows the dialog for a token it lost.
    async fn kept(&self, token: &str) -> ashpd::Result<bool> {
        let looked_up = quick(async {
            let connection = self.remote.connection();
            let args = ("remote-desktop", token);
            Ok(connection
                .call_method(
                    Some(PERMISSION_STORE),
                    PERMISSION_STORE_PATH,
                    Some(PERMISSION_STORE),
                    "Lookup",
                    &args,
                )
                .await?)
        })
        .await;
        match looked_up {
            Ok(_) => Ok(true),
            Err(ashpd::Error::Zbus(zbus::Error::MethodError(name, _, _)))
                if name.as_str() == "org.freedesktop.portal.Error.NotFound" =>
            {
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    /// A start that sharing going off or the core stopping cut short: back
    /// to idle, with nothing to say about it.
    fn cut_short(&self) -> Ended {
        self.update(|state| {
            if matches!(state.phase, Phase::Starting { .. }) {
                state.phase = Phase::Idle;
            }
            state.asked = false;
        });
        Ended::Closed
    }

    fn give_up(&self, note: Note, requested: bool) -> Ended {
        tracing::info!(?note, "the portal session did not start");
        let mut again = false;
        self.update(|state| again = state.start_failed(note, requested));
        if again {
            Ended::AskAgain
        } else {
            Ended::NotStarted
        }
    }

    /// Asks for the devices and monitors and starts `session`: through the
    /// dialog when `requested`, otherwise only what the restore token brings
    /// back. Closing a failed session also takes down a dialog it showed.
    async fn start(
        &self,
        session: &Arc<Session<RemoteDesktop>>,
        requested: bool,
        closed: &mut (impl Stream + Unpin),
        generation: u64,
    ) -> Result<(Layout, bool), Note> {
        let started = self.started(session, requested, closed, generation).await;
        if started.is_err() {
            self.close(session).await;
        }
        started
    }

    /// The shared monitors and whether the clipboard was allowed.
    async fn started(
        &self,
        session: &Session<RemoteDesktop>,
        requested: bool,
        closed: &mut (impl Stream + Unpin),
        generation: u64,
    ) -> Result<(Layout, bool), Note> {
        let token = self.tokens.load().map(|saved| saved.token);
        // A refused or unknown token is spent; the next start asks.
        let refused = |error: ashpd::Error| {
            let spent = matches!(
                error,
                ashpd::Error::Response(_)
                    | ashpd::Error::Portal(ashpd::PortalError::InvalidArgument(_))
            );
            if token.is_some() && spent {
                self.tokens.store(None);
            }
            self.note(error)
        };
        self.select(session, token.as_deref())
            .await
            .map_err(refused)?;
        let limit = (!requested).then_some(RESTORE_LIMIT);
        // A stream's position names its output only if none moved while the
        // desktop started it.
        let start = self.start_within(session, closed, limit, generation);
        let (started, outputs) = self.steady(start, generation).await;
        // Outputs cut short by the end must not replace the saved approval.
        if self.ending(generation) {
            return Err(Note::Failed(CLOSING.into()));
        }
        let Some(started) = started else {
            self.tokens.store(None);
            return Err(Note::Failed(RESTORE_FAILED.into()));
        };
        let selected = started.map_err(refused)?;
        tracing::debug!(?selected, "the desktop started the portal session");
        let streams = selected.streams().iter().map(|stream| StreamFacts {
            node: stream.pipe_wire_node_id(),
            id: stream.id(),
            position: stream.position(),
            size: stream.size(),
        });
        let layout = Layout::new(streams, outputs.as_deref().ok());
        let wanted = DeviceType::KEYBOARD | DeviceType::POINTER;
        let missing = if !selected.devices().contains(wanted) {
            Some("remote interaction was not allowed in the dialog")
        } else if layout.is_empty() {
            Some("no screen was chosen in the dialog")
        } else {
            None
        };
        // A token restores the same choice, so one that falls short is
        // dropped and the next request shows the dialog again.
        if self.persists {
            let saved = selected
                .restore_token()
                .filter(|_| missing.is_none())
                .map(|token| Saved {
                    token: token.into(),
                    outputs: layout.shared(),
                });
            self.tokens.store(saved.as_ref());
        }
        if token.is_some() && layout.is_empty() {
            return Err(Note::Paused(SCREENS_GONE));
        }
        if let Some(missing) = missing {
            return Err(Note::Failed(missing.into()));
        }
        // The outputs moved while the desktop started it, so its streams
        // name none: it did not start, and a request made meanwhile goes on.
        if outputs == Err(Unsteady::Moved) {
            return Err(Note::Paused(SCREENS_MOVED));
        }
        Ok((layout, selected.is_clipboard_enabled()))
    }

    /// The steps before `Start`, which the portal answers without asking.
    async fn select(
        &self,
        session: &Session<RemoteDesktop>,
        token: Option<&str>,
    ) -> ashpd::Result<()> {
        if let Some(clipboard) = &self.clipboard
            && let Err(error) = quick(clipboard.request(session, Default::default())).await
        {
            tracing::debug!(%error, "the portal refused clipboard access");
        }
        let mut devices =
            SelectDevicesOptions::default().set_devices(DeviceType::KEYBOARD | DeviceType::POINTER);
        if self.persists {
            devices = devices
                .set_persist_mode(PersistMode::ExplicitlyRevoked)
                .set_restore_token(token);
        }
        quick(async {
            self.remote
                .select_devices(session, devices)
                .await?
                .response()
        })
        .await?;
        let mut sources = SelectSourcesOptions::default()
            .set_sources(SourceType::MONITOR)
            .set_multiple(true);
        if self.embedded_cursor {
            sources = sources.set_cursor_mode(CursorMode::EMBEDDED);
        }
        quick(async {
            self.screencast
                .select_sources(session, sources)
                .await?
                .response()
        })
        .await
    }

    /// `Start`, under a request named here so it can be closed: a restore
    /// still unanswered after `limit` is showing the dialog, and closing its
    /// request takes the dialog down. `None` when it was closed for that.
    async fn start_within(
        &self,
        session: &Session<RemoteDesktop>,
        closed: &mut (impl Stream + Unpin),
        limit: Option<Duration>,
        generation: u64,
    ) -> Option<ashpd::Result<SelectedDevices>> {
        if self.ending(generation) {
            return Some(Err(ashpd::Error::NoResponse));
        }
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let handle = format!("cogpit{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let connection = self.remote.connection();
        let Some(sender) = connection.unique_name() else {
            return Some(Err(ashpd::Error::NoResponse));
        };
        let predicted = format!(
            "/org/freedesktop/portal/desktop/request/{}/{handle}",
            sender.trim_start_matches(':').replace('.', "_")
        );
        let (mut request, mut responses) = match quick(request_at(connection, predicted)).await {
            Ok(request) => request,
            Err(error) => return Some(Err(error)),
        };
        let options = HashMap::from([("handle_token", Variant::from(handle.as_str()))]);
        let returned = quick(async {
            let reply = self
                .remote
                .call_method("Start", &(session, "", options))
                .await
                .map_err(|error| ashpd::Error::Portal(error.into()))?;
            Ok(reply.body().deserialize::<OwnedObjectPath>()?)
        })
        .await;
        let moved = match returned {
            Ok(path) if path.as_str() == request.path().as_str() => Ok(None),
            // An older portal names the request itself.
            Ok(path) => quick(request_at(connection, path.to_string()))
                .await
                .map(Some),
            Err(error) => Err(error),
        };
        match moved {
            Ok(None) => {}
            Ok(Some(actual)) => (request, responses) = actual,
            Err(error) => {
                self.withdraw(&request).await;
                return Some(Err(error));
            }
        }
        let answered = async {
            tokio::select! {
                message = responses.next() => {
                    let message = message.ok_or(ashpd::Error::NoResponse)?;
                    match message.body().deserialize::<Response<SelectedDevices>>()? {
                        Response::Ok(selected) => Ok(Some(selected)),
                        Response::Err(error) => Err(error.into()),
                    }
                }
                _ = closed.next() => Ok(None),
                () = self.ended(generation) => Ok(None),
            }
        };
        let answered = match limit {
            None => answered.await,
            Some(limit) => match tokio::time::timeout(limit, answered).await {
                Ok(answered) => answered,
                Err(_) => {
                    self.withdraw(&request).await;
                    return None;
                }
            },
        };
        match answered {
            Ok(Some(selected)) => Some(Ok(selected)),
            Ok(None) => {
                tracing::info!(
                    ending = self.ending(generation),
                    "the portal session closed while starting"
                );
                self.withdraw(&request).await;
                Some(Err(ashpd::Error::NoResponse))
            }
            Err(error) => Some(Err(error)),
        }
    }

    /// Closes `request`, and with it any dialog it shows.
    async fn withdraw(&self, request: &zbus::Proxy<'_>) {
        if let Err(error) = quick(async { Ok(request.call_method("Close", &()).await?) }).await {
            tracing::debug!(%error, "closing a portal request failed");
        }
    }

    fn note(&self, error: ashpd::Error) -> Note {
        match error {
            ashpd::Error::Response(ashpd::desktop::ResponseError::Cancelled) => Note::Declined,
            ashpd::Error::Response(ashpd::desktop::ResponseError::Other) => {
                Note::Failed("the desktop refused to start remote control".into())
            }
            error => Note::Failed(self.failed(error).to_string()),
        }
    }

    /// Sends one event to `monitor` through the session.
    pub(super) async fn send(
        &self,
        session: &Session<RemoteDesktop>,
        monitor: &Monitor,
        event: &InputEvent,
    ) -> ashpd::Result<()> {
        let remote = &self.remote;
        match event {
            InputEvent::Move { x, y } => {
                let x = Monitor::logical(*x, monitor.width);
                let y = Monitor::logical(*y, monitor.height);
                remote
                    .notify_pointer_motion_absolute(session, monitor.node, x, y, Default::default())
                    .await
            }
            InputEvent::Button { button, action } => {
                remote
                    .notify_pointer_button(
                        session,
                        button_code(*button),
                        key_state(*action),
                        Default::default(),
                    )
                    .await
            }
            InputEvent::Scroll { dx, dy } => {
                for (axis, steps) in [(Axis::Vertical, *dy), (Axis::Horizontal, *dx)] {
                    if steps != 0 {
                        remote
                            .notify_pointer_axis_discrete(session, axis, steps, Default::default())
                            .await?;
                    }
                }
                Ok(())
            }
            InputEvent::Key { code, action } => {
                remote
                    .notify_keyboard_keycode(
                        session,
                        i32::from(code.evdev()),
                        key_state(*action),
                        Default::default(),
                    )
                    .await
            }
            InputEvent::Text { text } => {
                for symbol in text.chars().filter_map(keysym) {
                    for state in [KeyState::Pressed, KeyState::Released] {
                        remote
                            .notify_keyboard_keysym(
                                session,
                                symbol as i32,
                                state,
                                Default::default(),
                            )
                            .await?;
                    }
                }
                Ok(())
            }
        }
    }
}

/// The request at `path`, listening for its answer.
async fn request_at(
    connection: &zbus::Connection,
    path: String,
) -> ashpd::Result<(zbus::Proxy<'static>, zbus::proxy::SignalStream<'static>)> {
    let request = zbus::Proxy::new(
        connection,
        DESTINATION,
        path,
        "org.freedesktop.portal.Request",
    )
    .await?;
    let responses = request.receive_signal("Response").await?;
    Ok((request, responses))
}

/// A portal call that answers at once; only the person's dialog may take long.
pub(super) async fn quick<T>(
    call: impl std::future::Future<Output = ashpd::Result<T>>,
) -> ashpd::Result<T> {
    tokio::time::timeout(CALL_TIMEOUT, call)
        .await
        .unwrap_or(Err(ashpd::Error::NoResponse))
}

/// Whether a call's error says the portal has no such session: it closed
/// it already, or is not running. A call that may never have reached the
/// portal says neither.
fn gone(error: &ashpd::Error) -> bool {
    use zbus::fdo::Error as Fdo;
    let ashpd::Error::Portal(ashpd::PortalError::ZBus(zbus::Error::FDO(error))) = error else {
        return false;
    };
    matches!(
        **error,
        Fdo::UnknownMethod(_)
            | Fdo::UnknownObject(_)
            | Fdo::UnknownInterface(_)
            | Fdo::ServiceUnknown(_)
            | Fdo::NameHasNoOwner(_)
    )
}

/// The Linux input event code (`BTN_*`).
fn button_code(button: Button) -> i32 {
    match button {
        Button::Left => 0x110,
        Button::Right => 0x111,
        Button::Middle => 0x112,
        Button::Back => 0x113,
        Button::Forward => 0x114,
    }
}

fn key_state(action: Action) -> KeyState {
    match action {
        Action::Down => KeyState::Pressed,
        Action::Up => KeyState::Released,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buttons_are_evdev_codes() {
        assert_eq!(button_code(Button::Left), 272);
        assert_eq!(button_code(Button::Right), 273);
        assert_eq!(button_code(Button::Middle), 274);
        assert_eq!(button_code(Button::Back), 275);
        assert_eq!(button_code(Button::Forward), 276);
        assert_eq!(key_state(Action::Down), KeyState::Pressed);
        assert_eq!(key_state(Action::Up), KeyState::Released);
    }

    #[test]
    fn only_a_portal_without_the_session_confirms_a_close() {
        let bus = |error| {
            ashpd::Error::Portal(ashpd::PortalError::ZBus(zbus::Error::FDO(Box::new(error))))
        };
        // What xdg-desktop-portal answers for a session it closed already.
        let closed =
            "Object does not exist at path “/org/freedesktop/portal/desktop/session/1_99/gone”";
        assert!(gone(&bus(zbus::fdo::Error::UnknownMethod(closed.into()))));
        assert!(gone(&bus(zbus::fdo::Error::ServiceUnknown(String::new()))));
        assert!(!gone(&bus(zbus::fdo::Error::LimitsExceeded(String::new()))));
        assert!(!gone(&bus(zbus::fdo::Error::NoReply(String::new()))));
        assert!(!gone(&ashpd::Error::NoResponse));
        assert!(!gone(&ashpd::Error::Portal(ashpd::PortalError::Failed(
            String::new()
        ))));
        // Nor does a broken connection, which loses the backend instead.
        let reset = || {
            let reset = std::io::Error::from(std::io::ErrorKind::ConnectionReset);
            ashpd::Error::Portal(ashpd::PortalError::ZBus(zbus::Error::InputOutput(
                Arc::new(reset),
            )))
        };
        assert!(!gone(&reset()));
        assert!(super::super::broken(&reset()));
    }
}
