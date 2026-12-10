//! The RemoteDesktop session and the input sent through it. A session starts
//! when the person is asked (the desktop's dialog) or, once they approved
//! it, from the restore token without a dialog. It closes after a while
//! without input when the token can bring it back.

use std::sync::Arc;
use std::time::{Duration, Instant};

use ashpd::desktop::remote_desktop::{
    Axis, DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions, SelectedDevices, StartOptions,
};
use ashpd::desktop::screencast::{CursorMode, SelectSourcesOptions, SourceType};
use ashpd::desktop::{PersistMode, Session};
use futures_util::StreamExt;

use super::keysym::keysym;
use super::layout::{Layout, Monitor, StreamFacts};
use super::{Note, Phase, Portal};
use crate::input::{Action, Button, InputEvent};

/// How often an active session checks whether it went idle.
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// A session with a restore token closes after this long without input.
const IDLE_CLOSE: Duration = Duration::from_secs(300);

pub(super) struct Active {
    pub session: Arc<Session<RemoteDesktop>>,
    pub clipboard: bool,
}

enum Ended {
    /// Closed by the desktop or the person, from its sharing indicator.
    Desktop,
    /// Closed by us after a while without input.
    Idle,
    /// The connection to the portal is gone.
    Lost,
}

impl Portal {
    /// Starts a session unless one is running or starting. `asking` when it
    /// shows the person the dialog. The caller holds the state lock.
    pub(super) fn start_session(self: &Arc<Self>, phase: &mut Phase, asking: bool) {
        if !matches!(phase, Phase::Idle) {
            return;
        }
        *phase = Phase::Starting { asking };
        let portal = Arc::clone(self);
        self.handle.spawn(async move { portal.run_session().await });
    }

    async fn run_session(self: Arc<Self>) {
        let clipboard = self.clipboard_signals().await;
        let session = match self.remote.create_session(Default::default()).await {
            Ok(session) => Arc::new(session),
            Err(error) => return self.give_up(self.note(error)),
        };
        let closed = match session.receive_closed().await {
            Ok(closed) => closed,
            Err(error) => return self.give_up(self.note(error)),
        };
        let mut closed = std::pin::pin!(closed);
        let (active, layout) = match self.start(&session).await {
            Ok(started) => started,
            Err(note) => return self.give_up(note),
        };
        tracing::info!(clipboard = active.clipboard, "portal session started");
        self.update(|state| {
            state.phase = Phase::Active(Arc::clone(&active));
            state.layout = layout;
            state.note = None;
            state.used = Instant::now();
        });
        // The first screenshot sizes the displays, and asks for screenshots
        // while the person who approved the session is still there.
        self.want_shots();

        let ended = tokio::select! {
            signal = closed.next() => match signal {
                Some(_) => Ended::Desktop,
                None => Ended::Lost,
            },
            () = self.idle() => Ended::Idle,
            () = self.serve_clipboard(&active, clipboard) => unreachable!("serving never ends"),
        };
        self.offer.reset();
        tracing::info!(ended = ?std::mem::discriminant(&ended), "portal session ended");
        self.update(|state| {
            if matches!(&state.phase, Phase::Active(current) if Arc::ptr_eq(current, &active)) {
                state.phase = Phase::Idle;
            }
            match ended {
                Ended::Desktop => state.note = Some(Note::Stopped),
                Ended::Lost => state.lost = Some(super::LOST.into()),
                Ended::Idle => {}
            }
        });
        if matches!(ended, Ended::Idle)
            && let Err(error) = active.session.close().await
        {
            tracing::debug!(%error, "closing the idle portal session failed");
        }
    }

    /// Resolves once the session has had no input for [`IDLE_CLOSE`], offers
    /// no clipboard text, and a restore token can start the next one
    /// without asking.
    async fn idle(&self) {
        loop {
            tokio::time::sleep(IDLE_CHECK).await;
            let idle = self.lock().used.elapsed() >= IDLE_CLOSE;
            if idle && !self.offer.offering() && self.tokens.exists() {
                return;
            }
        }
    }

    fn give_up(&self, note: Note) {
        tracing::info!(?note, "the portal session did not start");
        self.update(|state| {
            state.phase = Phase::Idle;
            state.note = Some(note);
        });
    }

    /// Asks for the devices and monitors and starts `session`: the dialog,
    /// unless the restore token stands in for it.
    async fn start(
        &self,
        session: &Arc<Session<RemoteDesktop>>,
    ) -> Result<(Arc<Active>, Layout), Note> {
        let started = self.started(session).await;
        if started.is_err()
            && let Err(error) = session.close().await
        {
            tracing::debug!(%error, "closing a failed portal session failed");
        }
        started
    }

    async fn started(
        &self,
        session: &Arc<Session<RemoteDesktop>>,
    ) -> Result<(Arc<Active>, Layout), Note> {
        let token = self.tokens.load();
        let selected = match self.select_and_start(session, token.as_deref()).await {
            Ok(selected) => selected,
            Err(error) => {
                // A refused or unknown token is spent; the next start asks.
                let spent = matches!(
                    error,
                    ashpd::Error::Response(_)
                        | ashpd::Error::Portal(ashpd::PortalError::InvalidArgument(_))
                );
                if token.is_some() && spent {
                    self.tokens.store(None);
                }
                return Err(self.note(error));
            }
        };
        tracing::debug!(?selected, "the desktop started the portal session");
        let layout = Layout::new(selected.streams().iter().map(|stream| StreamFacts {
            node: stream.pipe_wire_node_id(),
            id: stream.id(),
            position: stream.position(),
            size: stream.size(),
        }));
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
            self.tokens
                .store(selected.restore_token().filter(|_| missing.is_none()));
        }
        if let Some(missing) = missing {
            return Err(Note::Failed(missing.into()));
        }
        let active = Active {
            session: Arc::clone(session),
            clipboard: selected.is_clipboard_enabled(),
        };
        Ok((Arc::new(active), layout))
    }

    async fn select_and_start(
        &self,
        session: &Session<RemoteDesktop>,
        token: Option<&str>,
    ) -> ashpd::Result<SelectedDevices> {
        if let Some(clipboard) = &self.clipboard
            && let Err(error) = clipboard.request(session, Default::default()).await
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
        self.remote
            .select_devices(session, devices)
            .await?
            .response()?;
        let mut sources = SelectSourcesOptions::default()
            .set_sources(SourceType::MONITOR)
            .set_multiple(true);
        if self.embedded_cursor {
            sources = sources.set_cursor_mode(CursorMode::EMBEDDED);
        }
        self.screencast
            .select_sources(session, sources)
            .await?
            .response()?;
        let selected = self
            .remote
            .start(session, None, StartOptions::default())
            .await?
            .response()?;
        Ok(selected)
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
}
