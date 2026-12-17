//! The stream protocol end to end: a real server and WebSocket clients
//! watching the fake backend.

mod common;

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use core_screen::backend::Backend;
use core_screen::backend::fake::FakeBackend;
use core_screen::input::InputEvent;
use core_screen::{ScreenState, router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use common::{jpeg_size, post, state};

const WAIT: Duration = Duration::from_secs(20);
/// Long enough for a frame that should not come to have come.
const QUIET: Duration = Duration::from_millis(600);

async fn serve(state: ScreenState) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
    addr
}

enum Incoming {
    Text(Value),
    Frame { header: Value, image: Vec<u8> },
    Closed,
}

impl std::fmt::Debug for Incoming {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Text(value) => write!(f, "text {value}"),
            Self::Frame { header, image } => write!(f, "frame {header} ({} bytes)", image.len()),
            Self::Closed => f.write_str("closed"),
        }
    }
}

struct Viewer {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl Viewer {
    async fn connect(addr: SocketAddr, query: &str) -> Self {
        let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/stream{query}"))
            .await
            .unwrap();
        Self { socket }
    }

    async fn send(&mut self, message: Value) {
        self.socket
            .send(Message::text(message.to_string()))
            .await
            .unwrap();
    }

    async fn receive(&mut self, wait: Duration) -> Option<Incoming> {
        loop {
            let next = tokio::time::timeout(wait, self.socket.next()).await.ok()?;
            return Some(match next {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => Incoming::Closed,
                Some(Ok(Message::Text(text))) => {
                    Incoming::Text(serde_json::from_str(&text).unwrap())
                }
                Some(Ok(Message::Binary(bytes))) => {
                    let length = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
                    Incoming::Frame {
                        header: serde_json::from_slice(&bytes[4..4 + length]).unwrap(),
                        image: bytes[4 + length..].to_vec(),
                    }
                }
                Some(Ok(_)) => continue,
            });
        }
    }

    async fn text(&mut self) -> Value {
        match self.receive(WAIT).await {
            Some(Incoming::Text(value)) => value,
            other => panic!("expected a text message, got {other:?}"),
        }
    }

    async fn frame(&mut self) -> (Value, Vec<u8>) {
        match self.receive(WAIT).await {
            Some(Incoming::Frame { header, image }) => (header, image),
            other => panic!("expected a frame, got {other:?}"),
        }
    }

    async fn nothing(&mut self) {
        if let Some(incoming) = self.receive(QUIET).await {
            panic!("expected silence, got {incoming:?}");
        }
    }

    async fn ack(&mut self, header: &Value) {
        self.send(json!({ "type": "ack", "seq": header["seq"] }))
            .await;
    }
}

async fn watching(backend: &str, query: &str) -> (Viewer, ScreenState, tempfile::TempDir) {
    let (state, data) = state(backend);
    let addr = serve(state.clone()).await;
    let viewer = Viewer::connect(addr, query).await;
    (viewer, state, data)
}

fn moved(fake: &FakeBackend, x: f64) {
    fake.inject("fake-1", &InputEvent::Move { x, y: 0.5 })
        .unwrap();
}

async fn until(condition: impl Fn() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !condition() {
        assert!(Instant::now() < deadline, "timed out");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn hello_then_frames_of_the_primary_display() {
    let (mut viewer, _state, _data) = watching("fake", "").await;
    let hello = viewer.text().await;
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["status"]["backend"], "fake");
    assert_eq!(hello["status"]["displays"].as_array().unwrap().len(), 2);

    let (header, image) = viewer.frame().await;
    assert_eq!(
        header,
        json!({ "type": "frame", "seq": 1, "display": "fake-1", "width": 1280, "height": 800, "sourceWidth": 1280, "sourceHeight": 800 })
    );
    assert_eq!(jpeg_size(&image), (1280, 800));
    // An idle screen sends nothing more.
    viewer.ack(&header).await;
    viewer.nothing().await;
}

#[tokio::test]
async fn at_most_two_frames_wait_for_acks() {
    let (mut viewer, state, _data) = watching("fake", "?maxWidth=320").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    let (first, _) = viewer.frame().await;
    assert_eq!(first["seq"], 1);

    moved(&fake, 0.1);
    let (second, _) = viewer.frame().await;
    assert_eq!(second["seq"], 2);

    // Two unacknowledged: the screen keeps changing, nothing more is sent.
    moved(&fake, 0.2);
    moved(&fake, 0.3);
    viewer.nothing().await;

    // One ack frees one slot, for the latest picture.
    viewer.ack(&first).await;
    let (third, _) = viewer.frame().await;
    assert_eq!(third["seq"], 3);
    moved(&fake, 0.4);
    viewer.nothing().await;

    // Acking frame 3 acks 2 as well; the change that waited goes out, once.
    viewer.ack(&third).await;
    let (fourth, _) = viewer.frame().await;
    assert_eq!(fourth["seq"], 4);
    viewer.nothing().await;
    moved(&fake, 0.5);
    let (fifth, _) = viewer.frame().await;
    assert_eq!(fifth["seq"], 5);
}

#[tokio::test]
async fn configure_resizes_and_switches_display() {
    let (mut viewer, _state, _data) = watching("fake", "?maxWidth=640").await;
    viewer.text().await;
    let (first, image) = viewer.frame().await;
    assert_eq!(
        (first["width"].clone(), first["height"].clone()),
        (json!(640), json!(400))
    );
    assert_eq!(jpeg_size(&image), (640, 400));
    viewer.ack(&first).await;

    // A new size re-sends the current picture even though it did not change.
    viewer
        .send(json!({ "type": "configure", "maxWidth": 320 }))
        .await;
    let (resized, _) = viewer.frame().await;
    assert_eq!(
        (resized["width"].clone(), resized["height"].clone()),
        (json!(320), json!(200))
    );
    viewer.ack(&resized).await;

    viewer
        .send(json!({ "type": "configure", "display": "fake-2" }))
        .await;
    let (other, image) = viewer.frame().await;
    assert_eq!(other["display"], "fake-2");
    assert_eq!(
        (other["sourceWidth"].clone(), other["width"].clone()),
        (json!(1920), json!(320))
    );
    assert_eq!(jpeg_size(&image), (320, 180));

    viewer
        .send(json!({ "type": "configure", "display": "nope" }))
        .await;
    let error = viewer.text().await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "SCREEN_DISPLAY_NOT_FOUND");
    viewer.send(json!({ "type": "configure", "fps": 0 })).await;
    assert_eq!(viewer.text().await["code"], "INVALID_REQUEST");
}

#[tokio::test]
async fn input_on_the_socket_reaches_the_watched_display() {
    let (mut viewer, state, _data) = watching("fake", "?display=fake-2&maxWidth=320").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    let (first, _) = viewer.frame().await;
    viewer.ack(&first).await;

    viewer
        .send(json!({ "type": "input", "events": [{ "type": "click", "x": 0.5, "y": 0.5, "button": "right" }] }))
        .await;
    until(|| fake.events().len() == 3).await;
    assert!(
        fake.events()
            .iter()
            .all(|recorded| recorded.display == "fake-2")
    );
    let (changed, _) = viewer.frame().await;
    assert_eq!(changed["seq"], 2);

    viewer.send(json!({ "type": "input", "events": [{ "type": "key", "code": "Nope", "action": "down" }] })).await;
    let error = viewer.text().await;
    assert_eq!(error["code"], "INVALID_REQUEST");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("unknown key code")
    );
    viewer.send(json!({ "type": "zoom" })).await;
    assert_eq!(viewer.text().await["code"], "INVALID_REQUEST");
    viewer.socket.send(Message::text("not json")).await.unwrap();
    assert_eq!(viewer.text().await["code"], "INVALID_REQUEST");
}

#[tokio::test]
async fn leaving_lets_go_of_held_keys_and_stops_the_capture() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    viewer.frame().await;
    assert_eq!(fake.active_captures(), 1);

    viewer
        .send(json!({ "type": "input", "events": [
            { "type": "key", "code": "ShiftLeft", "action": "down" },
            { "type": "button", "button": "left", "action": "down" },
        ] }))
        .await;
    until(|| fake.events().len() == 2).await;
    viewer.socket.close(None).await.unwrap();

    until(|| fake.events().len() == 4).await;
    let released: Vec<InputEvent> = fake.events()[2..]
        .iter()
        .map(|recorded| recorded.event.clone())
        .collect();
    assert_eq!(
        serde_json::to_value(released).unwrap(),
        json!([
            { "type": "button", "button": "left", "action": "up" },
            { "type": "key", "code": "ShiftLeft", "action": "up" },
        ])
    );
    until(|| fake.active_captures() == 0).await;
}

#[tokio::test]
async fn leaving_cancels_input_still_queued() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    viewer.frame().await;
    // Each batch of 30 drags takes about four seconds of pauses.
    let drag =
        json!({ "type": "drag", "from": { "x": 0.1, "y": 0.1 }, "to": { "x": 0.9, "y": 0.9 } });
    let batch = json!({ "type": "input", "events": vec![drag; 30] });
    viewer.send(batch.clone()).await;
    viewer.send(batch).await;
    until(|| fake.events().len() >= 3).await;
    viewer.socket.close(None).await.unwrap();

    tokio::time::sleep(Duration::from_millis(1500)).await;
    let events = fake.events();
    assert!(
        events.len() < 30 * 13,
        "{} events: queued input kept running",
        events.len()
    );
    assert_eq!(
        serde_json::to_value(&events.last().unwrap().event).unwrap(),
        json!({ "type": "button", "button": "left", "action": "up" })
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        fake.events().len(),
        events.len(),
        "input went on after the release"
    );
}

#[tokio::test]
async fn a_release_of_input_stops_queued_input_and_lets_go_of_held_keys() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    viewer.frame().await;
    viewer
        .send(json!({ "type": "input", "events": [{ "type": "key", "code": "ShiftLeft", "action": "down" }] }))
        .await;
    until(|| fake.events().len() == 1).await;
    let drag =
        json!({ "type": "drag", "from": { "x": 0.1, "y": 0.1 }, "to": { "x": 0.9, "y": 0.9 } });
    let batch = json!({ "type": "input", "events": vec![drag; 30] });
    viewer.send(batch.clone()).await;
    viewer.send(batch).await;
    until(|| fake.events().len() >= 4).await;

    assert_eq!(
        post(&state, "/release", json!({ "scope": "input" }))
            .await
            .status,
        204
    );
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let events = fake.events();
    assert!(
        events.len() < 1 + 30 * 13,
        "{} events: input kept running",
        events.len()
    );
    let tail: Vec<Value> = events[events.len() - 2..]
        .iter()
        .map(|recorded| serde_json::to_value(&recorded.event).unwrap())
        .collect();
    assert!(
        tail.contains(&json!({ "type": "key", "code": "ShiftLeft", "action": "up" })),
        "Shift still down: {tail:?}"
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(fake.events().len(), events.len(), "input went on");

    // The viewer stays; input it sends after the release runs.
    viewer
        .send(json!({ "type": "input", "events": [{ "type": "press", "keys": ["KeyA"] }] }))
        .await;
    until(|| fake.events().len() == events.len() + 2).await;
}

#[tokio::test]
async fn sharing_going_off_ends_every_stream_and_the_next_opens_again() {
    let (state, _data) = state("fake");
    let addr = serve(state.clone()).await;
    let fake = state.fake().unwrap();
    let mut first = Viewer::connect(addr, "").await;
    first.text().await;
    first.frame().await;
    // One that watches nothing yet has no capture to lose.
    let mut second = Viewer::connect(addr, "?display=nope").await;
    second.text().await;
    assert_eq!(second.text().await["code"], "SCREEN_DISPLAY_NOT_FOUND");
    assert_eq!(fake.active_captures(), 1);

    assert_eq!(
        post(&state, "/release", json!({ "scope": "all" }))
            .await
            .status,
        204
    );
    for viewer in [&mut first, &mut second] {
        loop {
            match viewer.receive(WAIT).await {
                Some(Incoming::Closed) => break,
                Some(_) => continue,
                None => panic!("the stream stayed open"),
            }
        }
    }
    until(|| fake.active_captures() == 0).await;

    let mut again = Viewer::connect(addr, "").await;
    again.text().await;
    again.frame().await;
}

#[tokio::test]
async fn two_viewers_share_one_capture() {
    let (state, _data) = state("fake");
    let addr = serve(state.clone()).await;
    let fake = state.fake().unwrap();
    let mut first = Viewer::connect(addr, "?maxWidth=320").await;
    let mut second = Viewer::connect(addr, "?maxWidth=640").await;
    for viewer in [&mut first, &mut second] {
        viewer.text().await;
        let (header, _) = viewer.frame().await;
        viewer.ack(&header).await;
    }
    assert_eq!(fake.active_captures(), 1);
    moved(&fake, 0.9);
    assert_eq!(first.frame().await.0["width"], 320);
    assert_eq!(second.frame().await.0["width"], 640);
    drop(first);
    drop(second);
    until(|| fake.active_captures() == 0).await;
}

#[tokio::test]
async fn an_unavailable_screen_says_why_and_closes() {
    let (mut viewer, _state, _data) = watching("vnc", "").await;
    let hello = viewer.text().await;
    assert_eq!(hello["status"]["available"], false);
    let error = viewer.text().await;
    assert_eq!(error["code"], "SCREEN_UNAVAILABLE");
    assert!(matches!(viewer.receive(WAIT).await, Some(Incoming::Closed)));
}

#[tokio::test]
async fn a_capture_the_person_stopped_says_so_and_closes() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    viewer.text().await;
    let (header, _) = viewer.frame().await;
    viewer.ack(&header).await;
    assert_eq!(post(&state, "/fake/stop", json!({})).await.status, 204);
    let error = viewer.text().await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "SCREEN_STOPPED");
    assert!(matches!(viewer.receive(WAIT).await, Some(Incoming::Closed)));
}

#[tokio::test]
async fn a_display_that_sleeps_says_so_and_shows_again_at_once_when_woken() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    viewer.text().await;
    let (header, _) = viewer.frame().await;
    viewer.ack(&header).await;
    let sleep = post(&state, "/fake/sleep?display=fake-1", json!({})).await;
    assert_eq!(sleep.status, 204);
    let error = viewer.text().await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "SCREEN_DISPLAY_ASLEEP");
    // Said once while the capture keeps retrying, and the stream stays open.
    tokio::time::sleep(Duration::from_millis(4000)).await;
    viewer.nothing().await;

    let woken = Instant::now();
    assert_eq!(post(&state, "/wake", json!({})).await.status, 204);
    let (header, _) = viewer.frame().await;
    assert_eq!(header["display"], "fake-1");
    // Not after the capture's back-off, by then 4 s.
    assert!(
        woken.elapsed() < Duration::from_secs(2),
        "{:?}",
        woken.elapsed()
    );
}

#[tokio::test]
async fn the_person_stopping_one_display_ends_every_viewers_stream() {
    let (state, _data) = state("fake");
    let addr = serve(state.clone()).await;
    let mut first = Viewer::connect(addr, "?display=fake-1").await;
    let mut second = Viewer::connect(addr, "?display=fake-2").await;
    for viewer in [&mut first, &mut second] {
        viewer.text().await;
        let (header, _) = viewer.frame().await;
        viewer.ack(&header).await;
    }
    let stopped = post(&state, "/fake/stop?display=fake-1", json!({})).await;
    assert_eq!(stopped.status, 204);
    for viewer in [&mut first, &mut second] {
        assert_eq!(viewer.text().await["code"], "SCREEN_STOPPED");
        assert!(matches!(viewer.receive(WAIT).await, Some(Incoming::Closed)));
    }
}

#[tokio::test]
async fn a_stopped_capture_cancels_queued_input_before_waiting_for_the_viewers_close() {
    let (mut viewer, state, _data) = watching("fake", "").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    viewer.frame().await;
    let drag =
        json!({ "type": "drag", "from": { "x": 0.1, "y": 0.1 }, "to": { "x": 0.9, "y": 0.9 } });
    viewer
        .send(json!({ "type": "input", "events": vec![drag; 30] }))
        .await;
    until(|| fake.events().len() >= 3).await;
    // The viewer reads nothing from here on, so it never answers the Close,
    // and the server waits a full second for it. Input must stop long before.
    let stopped = Instant::now();
    assert_eq!(post(&state, "/fake/stop", json!({})).await.status, 204);
    let (mut count, mut last_change) = (fake.events().len(), Instant::now());
    while last_change.elapsed() < Duration::from_millis(400) {
        assert!(stopped.elapsed() < WAIT, "input never stopped");
        tokio::time::sleep(Duration::from_millis(20)).await;
        let now = fake.events().len();
        if now != count {
            (count, last_change) = (now, Instant::now());
        }
    }
    let input_stopped = last_change.duration_since(stopped);
    assert!(
        input_stopped < Duration::from_millis(900),
        "input ran for {input_stopped:?} after the stop, behind the close handshake"
    );
}

#[tokio::test]
async fn an_unknown_display_waits_for_a_configure() {
    let (mut viewer, _state, _data) = watching("fake", "?display=nope").await;
    viewer.text().await;
    assert_eq!(viewer.text().await["code"], "SCREEN_DISPLAY_NOT_FOUND");
    viewer
        .send(json!({ "type": "configure", "display": "fake-1" }))
        .await;
    assert_eq!(viewer.frame().await.0["display"], "fake-1");
}

#[tokio::test]
async fn a_bad_query_is_refused_before_the_upgrade() {
    let (state, _data) = state("fake");
    let addr = serve(state).await;
    let error = tokio_tungstenite::connect_async(format!("ws://{addr}/stream?fps=0"))
        .await
        .unwrap_err();
    let tokio_tungstenite::tungstenite::Error::Http(response) = error else {
        panic!("expected an HTTP refusal, got {error}");
    };
    assert_eq!(response.status(), 400);
}

#[tokio::test]
async fn the_fake_redraws_what_the_stream_shows() {
    // Frames follow the pointer: what an agent clicks shows up in the picture.
    let (mut viewer, state, _data) = watching("fake", "").await;
    let fake = state.fake().unwrap();
    viewer.text().await;
    let (first, before) = viewer.frame().await;
    viewer.ack(&first).await;
    fake.inject("fake-1", &InputEvent::Text { text: "abc".into() })
        .unwrap();
    let (_, after) = viewer.frame().await;
    assert_ne!(before, after);
}
