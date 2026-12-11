//! Plain text through the portal's Clipboard interface, which works only in a
//! session that asked for it before it started. Text set here is offered
//! until another program takes the clipboard or the session ends.

use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

use ashpd::desktop::Session;
use ashpd::desktop::clipboard::{Clipboard, SelectionOwnerChanged, SetSelectionOptions};
use ashpd::desktop::remote_desktop::RemoteDesktop;
use futures_util::{Stream, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;

use super::remote::{Active, quick};
use super::{CALL_TIMEOUT, Portal};
use crate::error::ScreenError;

/// Offered in this order; the first the clipboard holds is the one read.
const TEXT_TYPES: [&str; 5] = [
    "text/plain;charset=utf-8",
    "UTF8_STRING",
    "text/plain",
    "STRING",
    "TEXT",
];
const MAX_TEXT: u64 = 16 << 20;

type Owners<'a> =
    Pin<Box<dyn Stream<Item = (Session<RemoteDesktop>, SelectionOwnerChanged)> + Send + 'a>>;
type Transfers<'a> = Pin<Box<dyn Stream<Item = (Session<RemoteDesktop>, String, u32)> + Send + 'a>>;

/// The clipboard signals, subscribed before the session starts.
pub(super) struct Signals<'a> {
    owners: Owners<'a>,
    transfers: Transfers<'a>,
}

#[derive(Default)]
pub(super) struct Offer {
    state: Mutex<OfferState>,
    /// Held across a set, and by whatever reads or hands out the offer, so
    /// none of them sees text the portal has not taken.
    settling: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct OfferState {
    /// The text this session offers.
    ours: Option<String>,
    /// What the clipboard holds, as its owner announced it.
    types: Vec<String>,
}

impl Offer {
    fn lock(&self) -> MutexGuard<'_, OfferState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn offering(&self) -> bool {
        self.lock().ours.is_some()
    }

    /// Forgets the offer when its session ends.
    pub fn clear(&self) {
        *self.lock() = OfferState::default();
    }

    fn offer(&self, text: Option<&str>) {
        self.lock().ours = text.map(Into::into);
    }

    fn owner_changed(&self, types: &[String], ours: bool) {
        let mut state = self.lock();
        state.types = types.to_vec();
        if !ours {
            state.ours = None;
        }
    }

    fn ours(&self) -> Option<String> {
        self.lock().ours.clone()
    }

    /// The text type to read the clipboard as, if it holds text.
    fn text_type(&self) -> Option<&'static str> {
        let state = self.lock();
        TEXT_TYPES
            .into_iter()
            .find(|wanted| state.types.iter().any(|held| held == wanted))
    }
}

impl Portal {
    pub(super) async fn clipboard_signals(&self) -> Option<Signals<'_>> {
        let clipboard = self.clipboard.as_ref()?;
        let subscribed = async {
            let owners: Owners<'_> = Box::pin(clipboard.receive_selection_owner_changed().await?);
            let transfers: Transfers<'_> = Box::pin(clipboard.receive_selection_transfer().await?);
            ashpd::Result::Ok(Signals { owners, transfers })
        };
        quick(subscribed)
            .await
            .inspect_err(|error| tracing::debug!(%error, "no portal clipboard signals"))
            .ok()
    }

    /// Follows the clipboard and hands our text to programs that paste it,
    /// for as long as `active` runs. Never resolves.
    pub(super) async fn serve_clipboard(&self, active: &Active, signals: Option<Signals<'_>>) {
        let (Some(clipboard), Some(mut signals), true) =
            (self.clipboard.as_ref(), signals, active.clipboard)
        else {
            return std::future::pending().await;
        };
        loop {
            tokio::select! {
                Some((_, change)) = signals.owners.next() => {
                    let _settled = self.offer.settling.lock().await;
                    self.offer.owner_changed(
                        change.mime_types(),
                        change.session_is_owner().unwrap_or(false),
                    );
                }
                Some((_, _, serial)) = signals.transfers.next() => {
                    let ours = {
                        let _settled = self.offer.settling.lock().await;
                        self.offer.ours()
                    };
                    let written = match ours {
                        Some(text) => write_selection(clipboard, active, serial, &text).await,
                        None => Err("nothing is offered".into()),
                    };
                    if let Err(error) = &written {
                        tracing::debug!(%error, "could not hand over the clipboard");
                    }
                    let done = clipboard
                        .selection_write_done(&active.session, serial, written.is_ok())
                        .await;
                    if let Err(error) = done {
                        tracing::debug!(%error, "could not finish a clipboard transfer");
                    }
                }
                else => return std::future::pending().await,
            }
        }
    }

    fn clipboard_session(self: &Arc<Self>) -> Result<(Arc<Active>, &Clipboard), ScreenError> {
        let clipboard = self.clipboard.as_ref().ok_or(ScreenError::Unsupported)?;
        let active = self.ready_session()?;
        if !active.clipboard {
            return Err(ScreenError::Unsupported);
        }
        Ok((active, clipboard))
    }

    pub(super) fn clipboard_get(self: &Arc<Self>) -> Result<Option<String>, ScreenError> {
        let (ours, kind) = {
            let _settled = self.offer.settling.blocking_lock();
            (self.offer.ours(), self.offer.text_type())
        };
        let (active, clipboard) = self.clipboard_session()?;
        if let Some(text) = ours {
            return Ok(Some(text));
        }
        let Some(kind) = kind else {
            return Ok(None);
        };
        self.block_on(CALL_TIMEOUT, async {
            let fd = clipboard
                .selection_read(&active.session, kind)
                .await
                .map_err(|error| self.failed(error))?;
            let mut bytes = Vec::new();
            pipe::Receiver::from_owned_fd(fd.into())
                .map_err(transfer_failed)?
                .take(MAX_TEXT)
                .read_to_end(&mut bytes)
                .await
                .map_err(transfer_failed)?;
            Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
        })
    }

    /// A paste that asks for the text meanwhile waits for the answer.
    pub(super) fn clipboard_set(self: &Arc<Self>, text: &str) -> Result<(), ScreenError> {
        let _settling = self.offer.settling.blocking_lock();
        let (active, clipboard) = self.clipboard_session()?;
        let options = SetSelectionOptions::default().set_mime_types(&TEXT_TYPES);
        let set = self.block_on(CALL_TIMEOUT, async {
            Ok(clipboard.set_selection(&active.session, options).await)
        });
        match set {
            Ok(Ok(())) => {
                let state = self.lock();
                if !state.runs(&active) {
                    return Err(ScreenError::Unavailable(
                        "Remote control ended before the clipboard was set".into(),
                    ));
                }
                self.offer.offer(Some(text));
                Ok(())
            }
            // Refused: the clipboard still holds what was offered before.
            Ok(Err(error)) => Err(self.failed(error)),
            // Unanswered: it may hold either, so neither is offered.
            Err(error) => {
                self.offer.offer(None);
                Err(error)
            }
        }
    }
}

async fn write_selection(
    clipboard: &Clipboard,
    active: &Active,
    serial: u32,
    text: &str,
) -> Result<(), String> {
    let fd = clipboard
        .selection_write(&active.session, serial)
        .await
        .map_err(|error| error.to_string())?;
    let mut sender = pipe::Sender::from_owned_fd(fd.into()).map_err(|error| error.to_string())?;
    tokio::time::timeout(CALL_TIMEOUT, sender.write_all(text.as_bytes()))
        .await
        .map_err(|_| "the program pasting did not read the text in time".to_string())?
        .map_err(|error| error.to_string())
}

fn transfer_failed(error: std::io::Error) -> ScreenError {
    ScreenError::Other(format!("Reading the clipboard failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_offer_lasts_until_another_program_takes_the_clipboard() {
        let offer = Offer::default();
        assert!(!offer.offering());
        offer.offer(Some("hello"));
        offer.owner_changed(&["text/plain".into()], true);
        assert_eq!(offer.ours().as_deref(), Some("hello"));
        offer.owner_changed(&["image/png".into()], false);
        assert!(!offer.offering());
        assert_eq!(offer.text_type(), None);
    }

    #[tokio::test]
    async fn the_offer_is_read_only_once_a_set_settles() {
        let offer = Arc::new(Offer::default());
        offer.offer(Some("old"));
        let settling = offer.settling.lock().await;
        let reader = Arc::clone(&offer);
        let read = tokio::spawn(async move {
            let _settled = reader.settling.lock().await;
            reader.ours()
        });
        tokio::task::yield_now().await;
        assert!(!read.is_finished());
        // The portal refused the new text: the paste gets the old one.
        drop(settling);
        assert_eq!(read.await.unwrap().as_deref(), Some("old"));
    }

    #[tokio::test]
    async fn an_ending_session_forgets_its_offer_without_waiting_for_a_set() {
        let offer = Offer::default();
        offer.offer(Some("old"));
        offer.owner_changed(&["text/plain".into()], true);
        let _setting = offer.settling.lock().await;
        offer.clear();
        assert!(!offer.offering());
        assert_eq!(offer.text_type(), None);
    }

    #[test]
    fn utf8_text_is_read_first() {
        let offer = Offer::default();
        offer.owner_changed(&["STRING".into(), "text/plain;charset=utf-8".into()], false);
        assert_eq!(offer.text_type(), Some("text/plain;charset=utf-8"));
        offer.owner_changed(&["TEXT".into()], false);
        assert_eq!(offer.text_type(), Some("TEXT"));
    }
}
