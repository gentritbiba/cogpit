//! `/v1/screen/stream`: a viewer's WebSocket. The core sends `hello`, then
//! JPEG frames (`u32` big-endian header length, JSON header, JPEG bytes) as
//! the display changes, at most [`MAX_IN_FLIGHT`] ahead of the viewer's acks
//! and at most `fps` a second. The viewer sends `ack`, `configure` and
//! `input`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use axum::extract::rejection::QueryRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, watch};

use crate::backend::Backend;
use crate::error::{ApiError, ScreenError};
use crate::input::{self, RequestEvent, Step};
use crate::pipeline::capture::Subscription;
use crate::pipeline::{self, EncodeOptions, ImageFormat};
use crate::routes::{QUALITIES, SIZES, blocking, query, within};
use crate::state::{Ran, ScreenState, Ticket};
use crate::types::{DisplayInfo, Frame};

pub const MAX_IN_FLIGHT: u64 = 2;
const DEFAULT_FPS: u32 = 30;
const MAX_FPS: u32 = 60;
const DISPLAYS_EVERY: Duration = Duration::from_secs(2);
const INPUT_QUEUE: usize = 256;
/// How long a closing stream waits for the viewer's own Close.
const CLOSE_WAIT: Duration = Duration::from_secs(1);

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamQuery {
    display: Option<String>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    quality: Option<u8>,
    fps: Option<u32>,
}

#[derive(Debug, Clone, PartialEq)]
struct Settings {
    display: Option<String>,
    encode: EncodeOptions,
    fps: u32,
}

impl Settings {
    fn new(request: &StreamQuery) -> Result<Self, ApiError> {
        let mut settings = Self {
            display: None,
            encode: EncodeOptions::default(),
            fps: DEFAULT_FPS,
        };
        settings.apply(request)?;
        Ok(settings)
    }

    /// Applies what `request` names, all or nothing.
    fn apply(&mut self, request: &StreamQuery) -> Result<(), ApiError> {
        let quality = match self.encode.format {
            ImageFormat::Jpeg { quality } => quality,
            ImageFormat::Png => pipeline::DEFAULT_QUALITY,
        };
        let next = Self {
            display: request.display.clone().or_else(|| self.display.clone()),
            encode: EncodeOptions {
                max_width: within("maxWidth", request.max_width, SIZES, self.encode.max_width)?,
                max_height: within(
                    "maxHeight",
                    request.max_height,
                    SIZES,
                    self.encode.max_height,
                )?,
                format: ImageFormat::Jpeg {
                    quality: within("quality", request.quality, QUALITIES, quality)?,
                },
            },
            fps: within("fps", request.fps, 1..=MAX_FPS, self.fps)?,
        };
        *self = next;
        Ok(())
    }
}

/// Keeps at most [`MAX_IN_FLIGHT`] frames unacknowledged and at most `fps` a second.
#[derive(Debug)]
pub(crate) struct Pacer {
    sent: u64,
    acked: u64,
    interval: Duration,
    last: Option<Instant>,
}

impl Pacer {
    pub fn new(fps: u32) -> Self {
        Self {
            sent: 0,
            acked: 0,
            interval: Self::interval(fps),
            last: None,
        }
    }

    fn interval(fps: u32) -> Duration {
        Duration::from_secs(1) / fps.max(1)
    }

    pub fn set_fps(&mut self, fps: u32) {
        self.interval = Self::interval(fps);
    }

    /// Acknowledges every frame up to `seq`. An ack for a frame never sent
    /// is ignored: it must not free credit for the frames still out.
    pub fn ack(&mut self, seq: u64) {
        if seq <= self.sent {
            self.acked = self.acked.max(seq);
        }
    }

    pub fn in_flight(&self) -> u64 {
        self.sent - self.acked
    }

    /// When the next frame may go, or `None` while the viewer is behind.
    pub fn ready_at(&self, now: Instant) -> Option<Instant> {
        if self.in_flight() >= MAX_IN_FLIGHT {
            return None;
        }
        Some(
            self.last
                .map_or(now, |last| (last + self.interval).max(now)),
        )
    }

    /// Records a frame going out and returns its sequence number.
    pub fn send(&mut self, now: Instant) -> u64 {
        self.sent += 1;
        self.last = Some(now);
        self.sent
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ClientMessage {
    Ack { seq: u64 },
    Configure(StreamQuery),
    Input { events: Vec<RequestEvent> },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameHeader<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    seq: u64,
    display: &'a str,
    width: u32,
    height: u32,
    source_width: u32,
    source_height: u32,
}

fn frame_message(header: &FrameHeader<'_>, image: &[u8]) -> Vec<u8> {
    let header = serde_json::to_vec(header).expect("a frame header serializes");
    let mut message = Vec::with_capacity(4 + header.len() + image.len());
    message.extend_from_slice(&(header.len() as u32).to_be_bytes());
    message.extend_from_slice(&header);
    message.extend_from_slice(image);
    message
}

fn error_message(error: &ApiError) -> Message {
    let body = json!({ "type": "error", "code": error.code(), "message": error.message() });
    Message::Text(body.to_string().into())
}

pub(crate) async fn upgrade(
    State(state): State<ScreenState>,
    request: Result<Query<StreamQuery>, QueryRejection>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let settings = match query(request).and_then(|request| Settings::new(&request)) {
        Ok(settings) => settings,
        Err(error) => return error.into_response(),
    };
    // Admitted here: sharing going off while the socket opens ends it.
    let mut ends = state.ends();
    let sharing = *ends.borrow_and_update();
    upgrade.on_upgrade(move |socket| serve(state, socket, settings, ends, sharing))
}

struct Batch {
    display: String,
    steps: Vec<Step>,
    /// The input generation it was queued under.
    admitted: u64,
    /// The sharing generation its stream was admitted under.
    sharing: u64,
}

/// Set when the viewer leaves, however its socket loop ends.
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Runs a viewer's input in order, then lets go of what it still holds.
/// Once `cancel` is set it stops the batch running at the next step and
/// drops the ones still queued; a release does the same to the batches
/// queued before it, and lets go of what they held itself.
async fn run_input(
    state: ScreenState,
    backend: Arc<dyn Backend>,
    mut batches: mpsc::Receiver<Batch>,
    errors: mpsc::UnboundedSender<ApiError>,
    cancel: Arc<AtomicBool>,
) {
    let source = state.input_source();
    while let Some(batch) = batches.recv().await {
        let (state, backend, cancel) = (state.clone(), backend.clone(), cancel.clone());
        let ran = blocking(move || {
            // Dropped once sharing went off after the stream was admitted;
            // after a release, it waits until what came before is ended.
            let Ok(_working) = state.enter(Ticket::Sharing(batch.sharing)) else {
                return Ok(Ran::Nothing);
            };
            state.run_input(
                backend.as_ref(),
                &batch.display,
                &batch.steps,
                source,
                batch.admitted,
                Some(&cancel),
            )
        })
        .await;
        match ran {
            Ok(Err(error)) => {
                let _ = errors.send(error.into());
            }
            Ok(Ok(_)) => {}
            Err(_) => return,
        }
    }
    let _ = blocking(move || state.let_go(backend.as_ref(), source)).await;
}

/// What a viewer is watching and what it was last sent.
struct View {
    subscription: Option<Subscription>,
    last_frame: Option<Arc<Frame>>,
    last_error: Option<ScreenError>,
    /// Send the latest frame again, re-encoded (the size changed).
    resend: bool,
}

impl View {
    fn watching(subscription: Option<Subscription>) -> Self {
        Self {
            subscription,
            last_frame: None,
            last_error: None,
            resend: true,
        }
    }

    /// The frame waiting to go out, if any.
    fn pending(&self) -> Option<Arc<Frame>> {
        let subscription = self.subscription.as_ref()?;
        let snapshot = subscription.snapshot.borrow();
        let frame = snapshot.frame.as_ref()?;
        let unsent = self
            .last_frame
            .as_ref()
            .is_none_or(|last| !Arc::ptr_eq(last, frame));
        (snapshot.error.is_none() && (self.resend || unsent)).then(|| frame.clone())
    }

    fn closed(&self) -> bool {
        self.subscription
            .as_ref()
            .is_some_and(|subscription| subscription.snapshot.borrow().closed)
    }

    async fn changed(&mut self) -> bool {
        match &mut self.subscription {
            Some(subscription) => subscription.snapshot.changed().await.is_ok(),
            None => std::future::pending().await,
        }
    }

    /// What the viewer must hear about the capture's latest change. Frames
    /// are not among them: they go out when the pacer allows.
    fn take_change(&mut self, alive: bool) -> Change {
        let Some(subscription) = self.subscription.as_mut() else {
            return Change::Nothing;
        };
        let snapshot = subscription.snapshot.borrow_and_update().clone();
        if !alive || snapshot.closed {
            let error = snapshot
                .error
                .unwrap_or_else(|| ScreenError::Unavailable("The screen capture stopped".into()));
            return Change::Ended(error_message(&error.into()));
        }
        match snapshot.error {
            // An error published before this viewer arrived is being retried.
            Some(error)
                if snapshot.seq > subscription.since
                    && self.last_error.as_ref() != Some(&error) =>
            {
                self.last_error = Some(error.clone());
                Change::Error(error_message(&error.into()))
            }
            _ => Change::Nothing,
        }
    }
}

enum Change {
    Nothing,
    Error(Message),
    /// The capture stopped for good; the socket closes after this.
    Ended(Message),
}

/// Closes with the WebSocket handshake, reading what the viewer still had in
/// flight. Dropping a socket with unread data makes Windows reset it, and the
/// viewer then loses the message sent just before the Close.
async fn close(socket: &mut WebSocket) {
    let _ = tokio::time::timeout(CLOSE_WAIT, async {
        if socket.send(Message::Close(None)).await.is_err() {
            return;
        }
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    socket.send(message).await.is_ok()
}

/// Tells the viewer about `change`; false once the socket is done.
async fn tell(socket: &mut WebSocket, change: Change) -> bool {
    match change {
        Change::Nothing => true,
        Change::Error(message) => send(socket, message).await,
        Change::Ended(message) => {
            let _ = send(socket, message).await;
            false
        }
    }
}

async fn send_json(socket: &mut WebSocket, value: serde_json::Value) -> bool {
    send(socket, Message::Text(value.to_string().into())).await
}

/// What a stream works with for its whole life.
struct Viewer {
    state: ScreenState,
    backend: Arc<dyn Backend>,
    /// The sharing generation it was admitted under.
    sharing: u64,
}

async fn serve(
    state: ScreenState,
    mut socket: WebSocket,
    mut settings: Settings,
    mut ends: watch::Receiver<u64>,
    sharing: u64,
) {
    let status = {
        let state = state.clone();
        match blocking(move || state.status(Some(Ticket::Sharing(sharing)))).await {
            Ok(status) => status,
            Err(error) => {
                let _ = send(&mut socket, error_message(&error)).await;
                close(&mut socket).await;
                return;
            }
        }
    };
    if !send_json(&mut socket, json!({ "type": "hello", "status": status })).await {
        return;
    }
    let backend = {
        let state = state.clone();
        match blocking(move || state.backend()).await {
            Ok(Ok(backend)) if status.available => backend,
            Ok(Ok(_)) => {
                let reason = status
                    .reason
                    .clone()
                    .unwrap_or_else(|| "The screen is unavailable".into());
                let _ = send(
                    &mut socket,
                    error_message(&ScreenError::Unavailable(reason).into()),
                )
                .await;
                close(&mut socket).await;
                return;
            }
            Ok(Err(error)) => {
                let _ = send(&mut socket, error_message(&error.into())).await;
                close(&mut socket).await;
                return;
            }
            Err(error) => {
                let _ = send(&mut socket, error_message(&error)).await;
                close(&mut socket).await;
                return;
            }
        }
    };
    let mut displays = status.displays;
    let mut pacer = Pacer::new(settings.fps);
    let (input, batches) = mpsc::channel(INPUT_QUEUE);
    let (errors_tx, mut errors) = mpsc::unbounded_channel();
    let cancel = Arc::new(AtomicBool::new(false));
    tokio::spawn(run_input(
        state.clone(),
        backend.clone(),
        batches,
        errors_tx,
        cancel.clone(),
    ));
    // Dropped before `input` when the stream ends: queued input is cancelled
    // before the queue closes.
    let cancel = CancelOnDrop(cancel);

    let viewer = Viewer {
        state: state.clone(),
        backend: backend.clone(),
        sharing,
    };
    let mut view = View::watching(None);
    match watch(&viewer, &displays, &settings) {
        Ok(subscription) => view = View::watching(Some(subscription)),
        Err(error) => {
            if !send(&mut socket, error_message(&error)).await {
                return;
            }
        }
    }
    let mut displays_tick = tokio::time::interval(DISPLAYS_EVERY);
    displays_tick.reset();

    loop {
        // Sharing went off, maybe while the stream set up: it closes
        // before anything else is sent or queued.
        if ends.has_changed().unwrap_or(true) {
            break;
        }
        let due = view
            .pending()
            .and_then(|_| pacer.ready_at(Instant::now()))
            .map(tokio::time::Instant::from_std);
        tokio::select! {
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Binary(bytes))) => String::from_utf8_lossy(&bytes).into_owned(),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                };
                let message = match serde_json::from_str::<ClientMessage>(&text) {
                    Ok(message) => message,
                    Err(error) => {
                        let error = ApiError::Invalid(format!("unreadable message: {error}"));
                        if !send(&mut socket, error_message(&error)).await {
                            break;
                        }
                        continue;
                    }
                };
                let outcome = match message {
                    ClientMessage::Ack { seq } => {
                        pacer.ack(seq);
                        Ok(())
                    }
                    ClientMessage::Configure(request) => {
                        // A new display is looked up in a fresh list, and the
                        // viewer hears of any change in it first.
                        if (request.display.is_some() || view.subscription.is_none())
                            && let Some(message) = refresh_displays(&viewer, &mut displays).await
                            && !send(&mut socket, message).await
                        {
                            break;
                        }
                        let configured = configure(&viewer, &displays, &mut settings, &mut pacer, &mut view, &request);
                        if !tell(&mut socket, view.take_change(true)).await {
                            break;
                        }
                        configured
                    }
                    ClientMessage::Input { events } => queue_input(&viewer, &input, &view, events),
                };
                if let Err(error) = outcome
                    && !send(&mut socket, error_message(&error)).await
                {
                    break;
                }
            }
            alive = view.changed() => if !tell(&mut socket, view.take_change(alive)).await {
                break;
            },
            () = sleep_until(due), if due.is_some() => {
                let Some(message) = next_frame(&mut view, &mut pacer, &settings).await else { continue };
                if !send(&mut socket, message).await {
                    break;
                }
            }
            Some(error) = errors.recv() => {
                if !send(&mut socket, error_message(&error)).await {
                    break;
                }
            }
            // Sharing went off: the loop's next turn closes the socket.
            Ok(()) = ends.changed() => ends.mark_changed(),
            _ = displays_tick.tick() => {
                if let Some(message) = refresh_displays(&viewer, &mut displays).await
                    && !send(&mut socket, message).await
                {
                    break;
                }
            }
        }
    }
    // Input stops before the close handshake can make anyone wait.
    drop(cancel);
    drop(input);
    close(&mut socket).await;
}

fn queue_input(
    viewer: &Viewer,
    input: &mpsc::Sender<Batch>,
    view: &View,
    events: Vec<RequestEvent>,
) -> Result<(), ApiError> {
    let steps = input::expand(events).map_err(ApiError::Invalid)?;
    let subscription = view
        .subscription
        .as_ref()
        .ok_or_else(|| ApiError::Invalid("choose a display before sending input".into()))?;
    input
        .try_send(Batch {
            display: subscription.display().into(),
            steps,
            admitted: viewer.state.admit_input(),
            sharing: viewer.sharing,
        })
        .map_err(|_| ApiError::Invalid("too much input at once; wait for it to apply".into()))
}

/// Encodes the frame waiting to go out and returns the message carrying it,
/// or the error that stopped it.
async fn next_frame(view: &mut View, pacer: &mut Pacer, settings: &Settings) -> Option<Message> {
    let frame = view.pending()?;
    let display = view.subscription.as_ref()?.display().to_owned();
    let options = settings.encode;
    let encoded = {
        let frame = frame.clone();
        blocking(move || pipeline::encode(&frame, &options)).await
    };
    view.resend = false;
    view.last_frame = Some(frame.clone());
    let encoded = match encoded.and_then(|result| result.map_err(ApiError::from)) {
        Ok(encoded) => encoded,
        Err(error) => return Some(error_message(&error)),
    };
    view.last_error = None;
    let header = FrameHeader {
        kind: "frame",
        seq: pacer.send(Instant::now()),
        display: &display,
        width: encoded.width,
        height: encoded.height,
        source_width: frame.width,
        source_height: frame.height,
    };
    Some(Message::Binary(
        frame_message(&header, &encoded.bytes).into(),
    ))
}

async fn sleep_until(due: Option<tokio::time::Instant>) {
    match due {
        Some(due) => tokio::time::sleep_until(due).await,
        None => std::future::pending().await,
    }
}

/// Subscribes to the display `settings` name, or the primary one.
fn watch(
    viewer: &Viewer,
    displays: &[DisplayInfo],
    settings: &Settings,
) -> Result<Subscription, ApiError> {
    let display = match &settings.display {
        Some(id) => displays
            .iter()
            .find(|display| &display.id == id)
            .ok_or_else(|| ScreenError::DisplayNotFound(id.clone()))?,
        None => displays
            .iter()
            .find(|display| display.primary)
            .or(displays.first())
            .ok_or_else(|| ScreenError::Unavailable("This desktop reports no displays".into()))?,
    };
    Ok(viewer.state.captures().subscribe(
        &viewer.backend,
        &display.id,
        settings.fps,
        viewer.sharing,
    )?)
}

/// Asks the backend for its displays; when they differ from what the viewer
/// was last told, records them and returns the `displays` message to send.
async fn refresh_displays(viewer: &Viewer, displays: &mut Vec<DisplayInfo>) -> Option<Message> {
    let (state, lister, sharing) = (viewer.state.clone(), viewer.backend.clone(), viewer.sharing);
    let current = blocking(move || state.opening(Ticket::Sharing(sharing), || lister.displays()))
        .await
        .ok()?
        .ok()?;
    if current == *displays {
        return None;
    }
    *displays = current;
    let body = json!({ "type": "displays", "displays": displays });
    Some(Message::Text(body.to_string().into()))
}

fn configure(
    viewer: &Viewer,
    displays: &[DisplayInfo],
    settings: &mut Settings,
    pacer: &mut Pacer,
    view: &mut View,
    request: &StreamQuery,
) -> Result<(), ApiError> {
    let mut next = settings.clone();
    next.apply(request)?;
    let switching = view.subscription.as_ref().is_none_or(|subscription| {
        next.display
            .as_deref()
            .is_some_and(|id| id != subscription.display())
    });
    if switching {
        // A capture that ended (the person stopped it) stays in `view` for
        // the caller to report, also when it ends while the new one starts.
        if view.closed() {
            return Ok(());
        }
        let switched = View::watching(Some(watch(viewer, displays, &next)?));
        if view.closed() {
            return Ok(());
        }
        *view = switched;
    } else if let Some(subscription) = &view.subscription {
        subscription.raise_fps(next.fps);
    }
    pacer.set_fps(next.fps);
    view.resend = true;
    *settings = next;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ScreenConfig;

    #[test]
    fn the_pacer_waits_for_acks_and_spaces_frames() {
        let start = Instant::now();
        let mut pacer = Pacer::new(10);
        assert_eq!(pacer.ready_at(start), Some(start));
        assert_eq!(pacer.send(start), 1);
        let next = pacer.ready_at(start).unwrap();
        assert_eq!(next, start + Duration::from_millis(100));
        assert_eq!(pacer.send(next), 2);
        assert_eq!(pacer.in_flight(), 2);
        assert_eq!(pacer.ready_at(next + Duration::from_secs(5)), None);

        pacer.ack(1);
        assert_eq!(pacer.in_flight(), 1);
        let later = next + Duration::from_secs(5);
        assert_eq!(pacer.ready_at(later), Some(later));
        // Acks for frames never sent, or older than one already acked, change nothing.
        pacer.ack(9);
        assert_eq!(pacer.in_flight(), 1);
        pacer.ack(0);
        assert_eq!(pacer.in_flight(), 1);
        pacer.ack(2);
        assert_eq!(pacer.in_flight(), 0);
        pacer.ack(1);
        assert_eq!(pacer.in_flight(), 0);
    }

    #[test]
    fn settings_validate_and_apply_all_or_nothing() {
        let mut settings = Settings::new(&StreamQuery::default()).unwrap();
        assert_eq!(settings.fps, DEFAULT_FPS);
        assert_eq!(settings.encode, EncodeOptions::default());

        let bad = StreamQuery {
            max_width: Some(800),
            fps: Some(500),
            ..StreamQuery::default()
        };
        assert!(settings.apply(&bad).is_err());
        assert_eq!(settings.encode.max_width, pipeline::DEFAULT_MAX_SIZE);

        let good = StreamQuery {
            display: Some("fake-2".into()),
            max_width: Some(800),
            quality: Some(50),
            ..StreamQuery::default()
        };
        settings.apply(&good).unwrap();
        assert_eq!(settings.display.as_deref(), Some("fake-2"));
        assert_eq!(settings.encode.max_width, 800);
        assert_eq!(settings.encode.format, ImageFormat::Jpeg { quality: 50 });
        // Unnamed fields keep their values.
        settings.apply(&StreamQuery::default()).unwrap();
        assert_eq!(settings.encode.max_width, 800);
        assert_eq!(settings.display.as_deref(), Some("fake-2"));
    }

    #[test]
    fn frame_messages_carry_their_header_length_first() {
        let header = FrameHeader {
            kind: "frame",
            seq: 3,
            display: "d",
            width: 2,
            height: 1,
            source_width: 4,
            source_height: 2,
        };
        let message = frame_message(&header, &[0xff, 0xd8]);
        let length = u32::from_be_bytes(message[..4].try_into().unwrap()) as usize;
        let parsed: serde_json::Value = serde_json::from_slice(&message[4..4 + length]).unwrap();
        assert_eq!(
            parsed,
            json!({ "type": "frame", "seq": 3, "display": "d", "width": 2, "height": 1, "sourceWidth": 4, "sourceHeight": 2 })
        );
        assert_eq!(&message[4 + length..], &[0xff, 0xd8]);
    }

    #[tokio::test]
    async fn switching_away_from_a_capture_that_ended_keeps_it_to_report() {
        let wait = Duration::from_secs(10);
        let data = tempfile::tempdir().unwrap();
        let state = ScreenState::new(ScreenConfig {
            data_dir: data.path().to_path_buf(),
            backend: Some("fake".into()),
        });
        let backend = state.backend().unwrap();
        let displays = backend.displays().unwrap();
        let mut settings = Settings::new(&StreamQuery::default()).unwrap();
        let mut pacer = Pacer::new(settings.fps);
        let viewer = Viewer {
            state: state.clone(),
            backend,
            sharing: state.admit_sharing(),
        };
        let subscription = watch(&viewer, &displays, &settings).unwrap();
        let mut view = View::watching(Some(subscription));
        let watched = view.subscription.as_mut().unwrap();
        watched.fresh_frame(wait).await.unwrap();

        state.fake().unwrap().stop_captures(Some("fake-1")).unwrap();
        tokio::time::timeout(wait, watched.snapshot.wait_for(|snapshot| snapshot.closed))
            .await
            .unwrap()
            .unwrap();
        let request = StreamQuery {
            display: Some("fake-2".into()),
            ..StreamQuery::default()
        };
        configure(
            &viewer,
            &displays,
            &mut settings,
            &mut pacer,
            &mut view,
            &request,
        )
        .unwrap();

        assert_eq!(view.subscription.as_ref().unwrap().display(), "fake-1");
        assert!(matches!(
            view.take_change(true),
            Change::Ended(Message::Text(text)) if text.contains("SCREEN_STOPPED")
        ));
        state.captures().close(wait);
    }
}
