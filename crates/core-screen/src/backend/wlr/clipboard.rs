//! The clipboard as plain text over `ext-data-control`, or
//! `wlr-data-control` where only that is offered. Both protocols have the
//! same shape; one macro writes the handlers for each.

use std::collections::HashMap;
use std::os::fd::{AsFd, OwnedFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use rustix::event::{PollFd, PollFlags, Timespec};
use rustix::pipe::PipeFlags;
use wayland_client::backend::ObjectId;
use wayland_client::protocol::{wl_registry, wl_seat};
use wayland_client::{
    Connection, Dispatch, Proxy, QueueHandle, delegate_noop, event_created_child,
};
use wayland_protocols::ext::data_control::v1::client::{
    ext_data_control_device_v1, ext_data_control_manager_v1, ext_data_control_offer_v1,
    ext_data_control_source_v1,
};
use wayland_protocols_wlr::data_control::v1::client::{
    zwlr_data_control_device_v1, zwlr_data_control_manager_v1, zwlr_data_control_offer_v1,
    zwlr_data_control_source_v1,
};

use super::client::{Client, Handler, lost_error};
use crate::error::ScreenError;

/// Text types, most wanted first; a source offers all of them.
const TEXT_TYPES: [&str; 5] = [
    "text/plain;charset=utf-8",
    "UTF8_STRING",
    "text/plain",
    "STRING",
    "TEXT",
];
const READ_TIMEOUT: Duration = Duration::from_secs(3);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_WRITERS: usize = 8;
static WRITERS: AtomicUsize = AtomicUsize::new(0);
/// Reads retried when the clipboard changed under one.
const READ_ATTEMPTS: usize = 3;
const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone)]
pub(super) enum DataControl {
    Ext {
        manager: ext_data_control_manager_v1::ExtDataControlManagerV1,
        device: ext_data_control_device_v1::ExtDataControlDeviceV1,
    },
    Wlr {
        manager: zwlr_data_control_manager_v1::ZwlrDataControlManagerV1,
        device: zwlr_data_control_device_v1::ZwlrDataControlDeviceV1,
    },
}

#[derive(Clone)]
enum Offer {
    Ext(ext_data_control_offer_v1::ExtDataControlOfferV1),
    Wlr(zwlr_data_control_offer_v1::ZwlrDataControlOfferV1),
}

enum Source {
    Ext(ext_data_control_source_v1::ExtDataControlSourceV1),
    Wlr(zwlr_data_control_source_v1::ZwlrDataControlSourceV1),
}

/// The offers the compositor announced, and which one is the clipboard.
#[derive(Default)]
pub(super) struct ClipboardState {
    offers: HashMap<ObjectId, (Offer, Vec<String>)>,
    selection: Option<ObjectId>,
    /// What we offer and its text, until another program takes the clipboard.
    source: Option<(Source, Arc<str>)>,
    finished: bool,
}

impl ClipboardState {
    fn select(&mut self, offer: Option<ObjectId>) {
        if let Some(previous) = self.selection.take()
            && Some(&previous) != offer.as_ref()
        {
            self.discard(&previous);
        }
        self.selection = offer;
    }

    fn discard(&mut self, offer: &ObjectId) {
        if self.selection.as_ref() != Some(offer)
            && let Some((offer, _)) = self.offers.remove(offer)
        {
            offer.destroy();
        }
    }

    fn cancelled(&mut self, source: &ObjectId) {
        if self
            .source
            .as_ref()
            .is_some_and(|(ours, _)| ours.id() == *source)
        {
            self.source = None;
        }
    }
}

impl Offer {
    fn receive(&self, mime: &str, fd: std::os::fd::BorrowedFd<'_>) {
        match self {
            Self::Ext(offer) => offer.receive(mime.into(), fd),
            Self::Wlr(offer) => offer.receive(mime.into(), fd),
        }
    }

    fn destroy(&self) {
        match self {
            Self::Ext(offer) => offer.destroy(),
            Self::Wlr(offer) => offer.destroy(),
        }
    }
}

impl Source {
    fn id(&self) -> ObjectId {
        match self {
            Self::Ext(source) => source.id(),
            Self::Wlr(source) => source.id(),
        }
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        match self {
            Self::Ext(source) => source.destroy(),
            Self::Wlr(source) => source.destroy(),
        }
    }
}

impl DataControl {
    /// Binds `ext-data-control`, else `wlr-data-control`, for `seat`.
    pub fn bind(
        advertised: impl Fn(&str) -> Option<(u32, u32)>,
        registry: &wl_registry::WlRegistry,
        seat: &wl_seat::WlSeat,
        qh: &QueueHandle<Handler>,
    ) -> Option<Self> {
        let ext = ext_data_control_manager_v1::ExtDataControlManagerV1::interface().name;
        let wlr = zwlr_data_control_manager_v1::ZwlrDataControlManagerV1::interface().name;
        if let Some((global, _)) = advertised(ext) {
            let manager: ext_data_control_manager_v1::ExtDataControlManagerV1 =
                registry.bind(global, 1, qh, ());
            let device = manager.get_data_device(seat, qh, ());
            return Some(Self::Ext { manager, device });
        }
        let (global, version) = advertised(wlr)?;
        let manager: zwlr_data_control_manager_v1::ZwlrDataControlManagerV1 =
            registry.bind(global, version.min(2), qh, ());
        let device = manager.get_data_device(seat, qh, ());
        Some(Self::Wlr { manager, device })
    }

    /// The clipboard's text, or `None` when it holds none.
    pub fn get(client: &Client) -> Result<Option<String>, ScreenError> {
        // While our own source holds the clipboard its text is ours to give:
        // no transfer, so busy paste writers never turn it empty. The
        // roundtrip lets a `cancelled` already sent arrive first.
        client.roundtrip(READ_TIMEOUT)?;
        {
            let state = client.shared.lock();
            if let Some(lost) = &state.lost {
                return Err(lost_error(lost));
            }
            if state.clipboard.finished {
                return Err(finished());
            }
            if let Some((_, text)) = &state.clipboard.source {
                return Ok(Some(text.to_string()));
            }
        }
        for _ in 0..READ_ATTEMPTS {
            let (read, write) = rustix::pipe::pipe_with(PipeFlags::CLOEXEC).map_err(|error| {
                ScreenError::Other(format!("could not read the clipboard: {error}"))
            })?;
            let asked = {
                let state = client.shared.lock();
                if let Some(lost) = &state.lost {
                    return Err(lost_error(lost));
                }
                let clipboard = &state.clipboard;
                if clipboard.finished {
                    return Err(finished());
                }
                let Some((id, (offer, mimes))) = clipboard
                    .selection
                    .as_ref()
                    .and_then(|id| Some((id, clipboard.offers.get(id)?)))
                else {
                    return Ok(None);
                };
                let Some(mime) = TEXT_TYPES
                    .iter()
                    .find(|wanted| mimes.iter().any(|mime| mime == *wanted))
                else {
                    return Ok(None);
                };
                // Asked under the lock: the dispatch thread destroys a
                // superseded offer only while holding it.
                offer.receive(mime, write.as_fd());
                id.clone()
            };
            client.flush()?;
            drop(write);
            let deadline = Instant::now() + READ_TIMEOUT;
            let bytes = read_all(read, deadline)?;
            if !bytes.is_empty() {
                return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
            }
            // A compositor may close the pipe of an offer the clipboard moved
            // on from before we hear of the new one: catch up, then compare.
            client.roundtrip(deadline.saturating_duration_since(Instant::now()))?;
            if client.shared.lock().clipboard.selection.as_ref() == Some(&asked) {
                return Ok(Some(String::new()));
            }
        }
        Err(ScreenError::Other(
            "The clipboard kept changing while Cogpit read it".into(),
        ))
    }

    /// Offers `text` as the clipboard until another program takes it.
    pub fn set(&self, client: &Client, text: &str) -> Result<(), ScreenError> {
        let text: Arc<str> = text.into();
        {
            // Under the lock, so the source the compositor selects last is
            // the one kept: a concurrent set cannot store an older one over it.
            let mut state = client.shared.lock();
            if state.clipboard.finished {
                return Err(finished());
            }
            let source = match self {
                Self::Ext { manager, device } => {
                    let source = manager.create_data_source(&client.qh, text.clone());
                    for mime in TEXT_TYPES {
                        source.offer(mime.into());
                    }
                    device.set_selection(Some(&source));
                    Source::Ext(source)
                }
                Self::Wlr { manager, device } => {
                    let source = manager.create_data_source(&client.qh, text.clone());
                    for mime in TEXT_TYPES {
                        source.offer(mime.into());
                    }
                    device.set_selection(Some(&source));
                    Source::Wlr(source)
                }
            };
            state.clipboard.source = Some((source, text));
        }
        client.roundtrip(READ_TIMEOUT)
    }
}

fn finished() -> ScreenError {
    ScreenError::Unavailable("The compositor stopped sharing the clipboard".into())
}

fn read_all(fd: OwnedFd, deadline: Instant) -> Result<Vec<u8>, ScreenError> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 64 * 1024];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let mut fds = [PollFd::new(&fd, PollFlags::IN)];
        let timeout = Timespec::try_from(left).unwrap_or_default();
        let ready = rustix::event::poll(&mut fds, Some(&timeout)).unwrap_or(0);
        if ready == 0 {
            return Err(ScreenError::Other(
                "The program holding the clipboard did not hand it over".into(),
            ));
        }
        match rustix::io::read(&fd, &mut chunk) {
            Ok(0) => return Ok(bytes),
            Ok(read) => {
                bytes.extend_from_slice(&chunk[..read]);
                if bytes.len() > MAX_BYTES {
                    return Err(ScreenError::Other(
                        "The clipboard holds too much text".into(),
                    ));
                }
            }
            Err(rustix::io::Errno::INTR | rustix::io::Errno::AGAIN) => {}
            Err(error) => {
                return Err(ScreenError::Other(format!(
                    "could not read the clipboard: {error}"
                )));
            }
        }
    }
}

/// Hands our text to a program pasting it, off the dispatch thread: the
/// reader may be slow. A reader that stops reading is
/// given up on after [`WRITE_TIMEOUT`], and at most [`MAX_WRITERS`] pastes
/// are served at once (more get an empty pipe), so stalled readers cannot
/// pile up threads.
fn send(text: &Arc<str>, fd: OwnedFd) {
    if WRITERS.fetch_add(1, Ordering::SeqCst) >= MAX_WRITERS {
        WRITERS.fetch_sub(1, Ordering::SeqCst);
        return;
    }
    let text = text.clone();
    let spawned = std::thread::Builder::new()
        .name("screen-clipboard".into())
        .spawn(move || {
            write_all(&fd, text.as_bytes(), Instant::now() + WRITE_TIMEOUT);
            drop(fd);
            WRITERS.fetch_sub(1, Ordering::SeqCst);
        });
    if spawned.is_err() {
        WRITERS.fetch_sub(1, Ordering::SeqCst);
    }
}

fn write_all(fd: &OwnedFd, mut bytes: &[u8], deadline: Instant) {
    let nonblocking = rustix::fs::fcntl_getfl(fd)
        .and_then(|flags| rustix::fs::fcntl_setfl(fd, flags | rustix::fs::OFlags::NONBLOCK));
    if nonblocking.is_err() {
        return;
    }
    while !bytes.is_empty() {
        let left = deadline.saturating_duration_since(Instant::now());
        let mut fds = [PollFd::new(fd, PollFlags::OUT)];
        let timeout = Timespec::try_from(left).unwrap_or_default();
        if left.is_zero() || rustix::event::poll(&mut fds, Some(&timeout)).unwrap_or(0) == 0 {
            return;
        }
        match rustix::io::write(fd, bytes) {
            Ok(written) => bytes = &bytes[written..],
            Err(rustix::io::Errno::INTR | rustix::io::Errno::AGAIN) => {}
            Err(_) => return,
        }
    }
}

macro_rules! data_control {
    ($variant:ident, $manager:ty, $device:ty, $device_mod:ident, $offer:ty, $offer_mod:ident, $source:ty, $source_mod:ident) => {
        impl Dispatch<$device, ()> for Handler {
            fn event(
                handler: &mut Self,
                _: &$device,
                event: $device_mod::Event,
                _: &(),
                _: &Connection,
                _: &QueueHandle<Self>,
            ) {
                handler.shared.update(|state| {
                    let clipboard = &mut state.clipboard;
                    match event {
                        $device_mod::Event::DataOffer { id } => {
                            clipboard
                                .offers
                                .insert(id.id(), (Offer::$variant(id), Vec::new()));
                        }
                        $device_mod::Event::Selection { id } => {
                            clipboard.select(id.map(|offer| offer.id()));
                        }
                        $device_mod::Event::PrimarySelection { id: Some(offer) } => {
                            clipboard.discard(&offer.id());
                        }
                        $device_mod::Event::Finished => clipboard.finished = true,
                        _ => {}
                    }
                });
            }

            event_created_child!(Handler, $device, [
                $device_mod::EVT_DATA_OFFER_OPCODE => ($offer, ()),
            ]);
        }

        impl Dispatch<$offer, ()> for Handler {
            fn event(
                handler: &mut Self,
                offer: &$offer,
                event: $offer_mod::Event,
                _: &(),
                _: &Connection,
                _: &QueueHandle<Self>,
            ) {
                if let $offer_mod::Event::Offer { mime_type } = event {
                    handler.shared.update(|state| {
                        if let Some((_, mimes)) = state.clipboard.offers.get_mut(&offer.id()) {
                            mimes.push(mime_type);
                        }
                    });
                }
            }
        }

        impl Dispatch<$source, Arc<str>> for Handler {
            fn event(
                handler: &mut Self,
                source: &$source,
                event: $source_mod::Event,
                text: &Arc<str>,
                _: &Connection,
                _: &QueueHandle<Self>,
            ) {
                match event {
                    $source_mod::Event::Send { fd, .. } => send(text, fd),
                    $source_mod::Event::Cancelled => {
                        handler
                            .shared
                            .update(|state| state.clipboard.cancelled(&source.id()));
                    }
                    _ => {}
                }
            }
        }

        delegate_noop!(Handler: $manager);
    };
}

data_control!(
    Ext,
    ext_data_control_manager_v1::ExtDataControlManagerV1,
    ext_data_control_device_v1::ExtDataControlDeviceV1,
    ext_data_control_device_v1,
    ext_data_control_offer_v1::ExtDataControlOfferV1,
    ext_data_control_offer_v1,
    ext_data_control_source_v1::ExtDataControlSourceV1,
    ext_data_control_source_v1
);

data_control!(
    Wlr,
    zwlr_data_control_manager_v1::ZwlrDataControlManagerV1,
    zwlr_data_control_device_v1::ZwlrDataControlDeviceV1,
    zwlr_data_control_device_v1,
    zwlr_data_control_offer_v1::ZwlrDataControlOfferV1,
    zwlr_data_control_offer_v1,
    zwlr_data_control_source_v1::ZwlrDataControlSourceV1,
    zwlr_data_control_source_v1
);
