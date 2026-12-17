//! The HTTP routes against the fake backend.

mod common;

use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use serde_json::{Value, json};

use common::{Answer, call, get, jpeg_size, post, state};

fn assert_error(answer: &Answer, status: u16, code: &str) {
    assert_eq!(
        answer.status.as_u16(),
        status,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(answer.json()["code"], code);
    assert!(
        answer.json()["error"]
            .as_str()
            .is_some_and(|message| !message.is_empty())
    );
}

#[tokio::test]
async fn status_lists_the_fakes_displays() {
    let (state, _data) = state("fake");
    let answer = get(&state, "/status").await;
    assert_eq!(answer.status, StatusCode::OK);
    let status = answer.json();
    assert_eq!(status["platform"], std::env::consts::OS);
    assert_eq!(status["backend"], "fake");
    assert_eq!(status["available"], true);
    assert!(status.get("reason").is_none());
    assert_eq!(
        status["permissions"],
        json!({ "capture": "granted", "input": "granted" })
    );
    assert_eq!(status["clipboard"], true);
    assert_eq!(
        status["displays"][0],
        json!({ "id": "fake-1", "name": "Fake display 1", "x": 0, "y": 0, "width": 1280, "height": 800, "scale": 1.0, "primary": true })
    );
    assert_eq!(status["displays"][1]["id"], "fake-2");
}

#[tokio::test]
async fn an_unknown_backend_is_unavailable_everywhere() {
    let (state, _data) = state("vnc");
    let status = get(&state, "/status").await.json();
    assert_eq!(status["available"], false);
    assert_eq!(status["backend"], Value::Null);
    assert!(status["reason"].as_str().unwrap().contains("vnc"));
    assert_eq!(status["displays"], json!([]));
    assert_eq!(status["permissions"]["capture"], "unsupported");

    assert_error(&get(&state, "/screenshot").await, 503, "SCREEN_UNAVAILABLE");
    let click = json!({ "events": [{ "type": "click", "x": 0.5, "y": 0.5 }] });
    assert_error(
        &post(&state, "/input", click).await,
        503,
        "SCREEN_UNAVAILABLE",
    );
    assert_error(&get(&state, "/clipboard").await, 503, "SCREEN_UNAVAILABLE");
    // Releasing never needs a backend.
    for scope in ["input", "all"] {
        let release = post(&state, "/release", json!({ "scope": scope })).await;
        assert_eq!(release.status, 204);
    }
    // The fake's test routes exist only where the fake runs.
    assert_eq!(get(&state, "/fake/events").await.status, 404);
    assert_eq!(post(&state, "/fake/stop", json!({})).await.status, 404);
    assert_eq!(post(&state, "/fake/sleep", json!({})).await.status, 404);
}

#[tokio::test]
async fn status_lists_live_displays_only_when_asked_and_refuses_other_values() {
    let (state, _data) = state("fake");
    let live = get(&state, "/status?live=1").await;
    assert_eq!(live.status, StatusCode::OK);
    assert_eq!(live.json()["displays"][1]["id"], "fake-2");
    let known = get(&state, "/status?live=0").await;
    assert_eq!(known.json()["displays"], live.json()["displays"]);
    assert_error(
        &get(&state, "/status?live=yes").await,
        400,
        "INVALID_REQUEST",
    );
}

#[tokio::test]
async fn a_release_answers_at_once_and_the_screen_opens_again_after() {
    let (state, _data) = state("fake");
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    for scope in ["input", "all"] {
        let release = post(&state, "/release", json!({ "scope": scope })).await;
        assert_eq!(release.status, 204);
    }
    assert_error(
        &post(&state, "/release", json!({ "scope": "everything" })).await,
        400,
        "INVALID_REQUEST",
    );
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    let click = json!({ "events": [{ "type": "click", "x": 0.5, "y": 0.5 }] });
    assert_eq!(post(&state, "/input", click).await.status, 204);
}

#[tokio::test]
async fn a_slow_platform_close_never_holds_the_answer_and_work_after_waits_for_it() {
    let (state, _data) = state("fake");
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    let fake = state.fake().unwrap();
    let takes = Duration::from_millis(1500);
    fake.slow_release(takes);
    let started = Instant::now();
    let release = post(&state, "/release", json!({ "scope": "all" })).await;
    assert_eq!(release.status, 204);
    assert!(started.elapsed() < Duration::from_millis(1200));
    assert_eq!(fake.releases(), 0);
    // Status opens nothing, so it answers meanwhile.
    assert_eq!(get(&state, "/status").await.status, StatusCode::OK);
    assert_eq!(fake.releases(), 0);
    // A screenshot needs the backend: it waits for the close.
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    assert_eq!(fake.releases(), 1);
    assert!(started.elapsed() >= takes);
}

#[test]
fn a_release_answers_while_every_blocking_thread_is_busy() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (state, _data) = state("fake");
        assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
        let fake = state.fake().unwrap();
        let (started, busy) = tokio::sync::oneshot::channel();
        let hold = tokio::task::spawn_blocking(move || {
            let _ = started.send(());
            std::thread::sleep(Duration::from_secs(3));
        });
        busy.await.unwrap();
        let asked = Instant::now();
        let release = post(&state, "/release", json!({ "scope": "all" })).await;
        assert_eq!(release.status, 204);
        assert!(asked.elapsed() < Duration::from_millis(1200));
        // The release worker closed it without a blocking-pool thread.
        assert_eq!(fake.releases(), 1);
        assert!(!hold.is_finished());
        hold.await.unwrap();
    });
}

#[tokio::test]
async fn the_fake_stops_the_captures_of_displays_it_has() {
    let (state, _data) = state("fake");
    let one = post(&state, "/fake/stop?display=fake-2", json!({})).await;
    assert_eq!(one.status, 204);
    assert_eq!(post(&state, "/fake/stop", json!({})).await.status, 204);
    assert_error(
        &post(&state, "/fake/stop?display=nope", json!({})).await,
        404,
        "SCREEN_DISPLAY_NOT_FOUND",
    );
}

#[tokio::test]
async fn a_sleeping_display_answers_asleep_until_woken() {
    let (state, _data) = state("fake");
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    let sleep = post(&state, "/fake/sleep?display=fake-1", json!({})).await;
    assert_eq!(sleep.status, 204);
    assert_error(
        &get(&state, "/screenshot").await,
        409,
        "SCREEN_DISPLAY_ASLEEP",
    );
    // The other display and the status are as before.
    let other = get(&state, "/screenshot?display=fake-2").await;
    assert_eq!(other.status, StatusCode::OK);
    assert_eq!(
        get(&state, "/status").await.json()["displays"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    assert_eq!(post(&state, "/wake", json!({})).await.status, 204);
    assert_eq!(state.fake().unwrap().wakes(), 1);
    assert_eq!(get(&state, "/screenshot").await.status, StatusCode::OK);
    // Waking an awake display changes nothing.
    let again = post(&state, "/wake", json!({ "display": "fake-2" })).await;
    assert_eq!(again.status, 204);
    assert_eq!(state.fake().unwrap().wakes(), 1);

    assert_error(
        &post(&state, "/wake", json!({ "display": "nope" })).await,
        404,
        "SCREEN_DISPLAY_NOT_FOUND",
    );
    assert_error(
        &post(&state, "/wake", json!({ "display": 3 })).await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &post(&state, "/fake/sleep?display=nope", json!({})).await,
        404,
        "SCREEN_DISPLAY_NOT_FOUND",
    );
}

#[tokio::test]
async fn waking_needs_a_backend_that_can() {
    let (state, _data) = state("vnc");
    assert_error(
        &post(&state, "/wake", json!({})).await,
        503,
        "SCREEN_UNAVAILABLE",
    );
}

#[tokio::test]
async fn a_screenshot_is_the_primary_display_as_jpeg() {
    let (state, _data) = state("fake");
    let answer = get(&state, "/screenshot").await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.header("content-type"), "image/jpeg");
    assert_eq!(answer.header("cache-control"), "no-store");
    assert_eq!(answer.header("x-screen-display"), "fake-1");
    assert_eq!(answer.header("x-screen-width"), "1280");
    assert_eq!(answer.header("x-screen-height"), "800");
    assert_eq!(answer.header("x-screen-source-width"), "1280");
    assert_eq!(answer.header("x-screen-source-height"), "800");
    assert_eq!(jpeg_size(&answer.body), (1280, 800));
    // The capture it started stops once nobody needs it.
    let fake = state.fake().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while fake.active_captures() > 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "the capture kept running"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_screenshot_fits_the_requested_size_and_format() {
    let (state, _data) = state("fake");
    let scaled = get(
        &state,
        "/screenshot?display=fake-2&maxWidth=640&maxHeight=640&quality=40",
    )
    .await;
    assert_eq!(scaled.status, StatusCode::OK);
    assert_eq!(scaled.header("x-screen-display"), "fake-2");
    assert_eq!(
        (
            scaled.header("x-screen-width"),
            scaled.header("x-screen-height")
        ),
        ("640", "360")
    );
    assert_eq!(scaled.header("x-screen-source-width"), "1920");
    assert_eq!(jpeg_size(&scaled.body), (640, 360));

    let png = get(&state, "/screenshot?format=png&maxWidth=320").await;
    assert_eq!(png.status, StatusCode::OK);
    assert_eq!(png.header("content-type"), "image/png");
    assert_eq!(&png.body[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(png.header("x-screen-width"), "320");
    assert_eq!(png.header("x-screen-height"), "200");
}

#[tokio::test]
async fn bad_screenshot_requests_are_refused() {
    let (state, _data) = state("fake");
    assert_error(
        &get(&state, "/screenshot?display=nope").await,
        404,
        "SCREEN_DISPLAY_NOT_FOUND",
    );
    assert_error(
        &get(&state, "/screenshot?maxWidth=1").await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &get(&state, "/screenshot?quality=0").await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &get(&state, "/screenshot?format=gif").await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &get(&state, "/screenshot?maxWidth=wide").await,
        400,
        "INVALID_REQUEST",
    );
}

#[tokio::test]
async fn input_is_expanded_and_reaches_the_named_display() {
    let (state, _data) = state("fake");
    let answer = post(
        &state,
        "/input",
        json!({ "events": [
            { "type": "click", "x": 0.5, "y": 0.25 },
            { "type": "press", "keys": ["ControlLeft", "KeyC"] },
        ] }),
    )
    .await;
    assert_eq!(answer.status, StatusCode::NO_CONTENT);
    let answer = post(
        &state,
        "/input",
        json!({ "display": "fake-2", "events": [{ "type": "text", "text": "héllo ✓" }] }),
    )
    .await;
    assert_eq!(answer.status, StatusCode::NO_CONTENT);

    let events = get(&state, "/fake/events").await.json();
    assert_eq!(
        events,
        json!([
            { "display": "fake-1", "event": { "type": "move", "x": 0.5, "y": 0.25 } },
            { "display": "fake-1", "event": { "type": "button", "button": "left", "action": "down" } },
            { "display": "fake-1", "event": { "type": "button", "button": "left", "action": "up" } },
            { "display": "fake-1", "event": { "type": "key", "code": "ControlLeft", "action": "down" } },
            { "display": "fake-1", "event": { "type": "key", "code": "KeyC", "action": "down" } },
            { "display": "fake-1", "event": { "type": "key", "code": "KeyC", "action": "up" } },
            { "display": "fake-1", "event": { "type": "key", "code": "ControlLeft", "action": "up" } },
            { "display": "fake-2", "event": { "type": "text", "text": "héllo ✓" } },
        ])
    );
}

#[tokio::test]
async fn bad_input_is_refused_before_anything_is_injected() {
    let (state, _data) = state("fake");
    let unknown_key = post(
        &state,
        "/input",
        json!({ "events": [
            { "type": "move", "x": 0.1, "y": 0.1 },
            { "type": "key", "code": "Hyper", "action": "down" },
        ] }),
    )
    .await;
    assert_error(&unknown_key, 400, "INVALID_REQUEST");
    assert!(
        unknown_key.json()["error"]
            .as_str()
            .unwrap()
            .contains("unknown key code `Hyper`")
    );
    assert_error(
        &post(&state, "/input", json!({ "events": [] })).await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &post(
            &state,
            "/input",
            json!({ "events": [{ "type": "move", "x": 2, "y": 0 }] }),
        )
        .await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &call(&state, Method::POST, "/input", Some("{not json")).await,
        400,
        "INVALID_REQUEST",
    );
    assert_error(
        &post(
            &state,
            "/input",
            json!({ "display": "nope", "events": [{ "type": "scroll", "dx": 0, "dy": 1 }] }),
        )
        .await,
        404,
        "SCREEN_DISPLAY_NOT_FOUND",
    );
    assert_eq!(get(&state, "/fake/events").await.json(), json!([]));
}

#[tokio::test]
async fn the_clipboard_round_trips_text() {
    let (state, _data) = state("fake");
    assert_eq!(
        get(&state, "/clipboard").await.json(),
        json!({ "text": null })
    );
    let set = call(
        &state,
        Method::PUT,
        "/clipboard",
        Some(r#"{"text":"copied ✓"}"#),
    )
    .await;
    assert_eq!(set.status, StatusCode::OK);
    assert_eq!(set.json(), json!({ "text": "copied ✓" }));
    assert_eq!(
        get(&state, "/clipboard").await.json(),
        json!({ "text": "copied ✓" })
    );
    assert_error(
        &call(&state, Method::PUT, "/clipboard", Some(r#"{"value":"x"}"#)).await,
        400,
        "INVALID_REQUEST",
    );
    let huge = json!({ "text": "x".repeat((1 << 20) + 1) }).to_string();
    assert_error(
        &call(&state, Method::PUT, "/clipboard", Some(&huge)).await,
        400,
        "INVALID_REQUEST",
    );
}

#[tokio::test]
async fn asking_for_a_permission_answers_the_status() {
    let (state, _data) = state("fake");
    let answer = post(&state, "/permissions", json!({ "kind": "capture" })).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(answer.json()["permissions"]["capture"], "granted");
    assert_error(
        &post(&state, "/permissions", json!({ "kind": "camera" })).await,
        400,
        "INVALID_REQUEST",
    );
}

#[tokio::test]
async fn skydive_validates_messages_and_never_uses_the_real_mac_under_a_fake_backend() {
    let (state, _data) = state("fake");
    for body in [
        json!({"action":"launch"}),
        json!({"action":"stop"}),
        json!({"action":"send","text":" "}),
        json!({"action":"send","text":"X".repeat(10001)}),
        json!({"action":"send","text":"x\u{0}y"}),
    ] {
        assert_error(
            &post(&state, "/skydive", body).await,
            400,
            "INVALID_REQUEST",
        );
    }
    for body in [
        json!({"action":"status"}),
        json!({"action":"send","text":"Hello"}),
    ] {
        assert_error(
            &post(&state, "/skydive", body).await,
            503,
            "SCREEN_UNAVAILABLE",
        );
    }
}
