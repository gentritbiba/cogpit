//! The HTTP routes under `/v1/screen`. The TS server authorized the caller
//! and decided the mode (off, view, control) before forwarding.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::backend::SkydiveAction;
use crate::backend::fake::FakeBackend;
use crate::error::{ApiError, ScreenError};
use crate::input::{self, RequestEvent};
use crate::pipeline::{self, EncodeOptions, ImageFormat};
use crate::state::{Release, ScreenState, StatusBody, Ticket};
use crate::stream;
use crate::types::PermissionKind;

/// How long a screenshot waits for its first frame.
const SCREENSHOT_WAIT: Duration = Duration::from_secs(10);
/// Clipboard text, in bytes.
const MAX_CLIPBOARD: usize = 1 << 20;
/// How long `/release` waits for the platform to close before answering;
/// what it still closes after, requests needing the backend wait for.
const RELEASE_WAIT: Duration = Duration::from_millis(900);
const CANNOT_WAKE: &str = "Cogpit cannot turn this display on from here on this desktop; wake it at the computer by moving the mouse or pressing a key";

pub fn router(state: ScreenState) -> Router {
    let router = Router::new()
        .route("/status", get(status))
        .route("/permissions", post(permissions))
        .route("/screenshot", get(screenshot))
        .route("/input", post(input))
        .route("/skydive", post(skydive))
        .route("/clipboard", get(clipboard_get).put(clipboard_set))
        .route("/release", post(release))
        .route("/wake", post(wake))
        .route("/stream", get(stream::upgrade));
    // Test routes exist only in a core the fake backend runs in.
    let router = if state.runs_fake() {
        router
            .route("/fake/events", get(fake_events))
            .route("/fake/stop", post(fake_stop))
            .route("/fake/sleep", post(fake_sleep))
    } else {
        router
    };
    router.with_state(state)
}

/// Runs a blocking backend call off the async runtime.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| ScreenError::Other(format!("the screen call failed: {error}")).into())
}

fn json_body<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, ApiError> {
    body.map(|Json(value)| value)
        .map_err(|rejection| ApiError::Invalid(rejection.body_text()))
}

pub(crate) fn query<T>(query: Result<Query<T>, QueryRejection>) -> Result<T, ApiError> {
    query
        .map(|Query(value)| value)
        .map_err(|rejection| ApiError::Invalid(rejection.body_text()))
}

/// Checks a size, quality or rate a caller asked for.
pub(crate) fn within<T: PartialOrd + Copy + std::fmt::Display>(
    name: &str,
    value: Option<T>,
    range: std::ops::RangeInclusive<T>,
    default: T,
) -> Result<T, ApiError> {
    match value {
        None => Ok(default),
        Some(value) if range.contains(&value) => Ok(value),
        Some(value) => Err(ApiError::Invalid(format!(
            "{name} must be {} to {}, got {value}",
            range.start(),
            range.end()
        ))),
    }
}

pub(crate) const SIZES: std::ops::RangeInclusive<u32> = 16..=8192;
pub(crate) const QUALITIES: std::ops::RangeInclusive<u8> = 1..=100;

#[derive(Deserialize)]
struct StatusQuery {
    live: Option<String>,
}

async fn status(
    State(state): State<ScreenState>,
    request: Result<Query<StatusQuery>, QueryRejection>,
) -> Result<Json<StatusBody>, ApiError> {
    let live = match query(request)?.live.as_deref() {
        None | Some("0") => false,
        Some("1") => true,
        Some(other) => return Err(ApiError::Invalid(format!("live must be 1, got {other}"))),
    };
    let live = live.then(|| Ticket::Sharing(state.admit_sharing()));
    Ok(Json(blocking(move || state.status(live)).await?))
}

#[derive(Deserialize)]
struct PermissionRequest {
    kind: PermissionKind,
}

async fn permissions(
    State(state): State<ScreenState>,
    body: Result<Json<PermissionRequest>, JsonRejection>,
) -> Result<Json<StatusBody>, ApiError> {
    let PermissionRequest { kind } = json_body(body)?;
    let sharing = state.admit_sharing();
    Ok(Json(
        blocking(move || state.request_permission(kind, sharing)).await??,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotQuery {
    display: Option<String>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    format: Option<String>,
    quality: Option<u8>,
}

async fn screenshot(
    State(state): State<ScreenState>,
    request: Result<Query<ScreenshotQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let request = query(request)?;
    let quality = within(
        "quality",
        request.quality,
        QUALITIES,
        pipeline::DEFAULT_QUALITY,
    )?;
    let format = match request.format.as_deref() {
        None | Some("jpeg") => ImageFormat::Jpeg { quality },
        Some("png") => ImageFormat::Png,
        Some(other) => {
            return Err(ApiError::Invalid(format!(
                "format must be jpeg or png, got {other}"
            )));
        }
    };
    let options = EncodeOptions {
        max_width: within(
            "maxWidth",
            request.max_width,
            SIZES,
            pipeline::DEFAULT_MAX_SIZE,
        )?,
        max_height: within(
            "maxHeight",
            request.max_height,
            SIZES,
            pipeline::DEFAULT_MAX_SIZE,
        )?,
        format,
    };
    let sharing = state.admit_sharing();
    let resolver = state.clone();
    let (backend, display) = blocking(move || {
        let backend = resolver.backend()?;
        let display = resolver.opening(Ticket::Sharing(sharing), || {
            resolver.resolve_display(&backend, request.display.as_deref())
        })?;
        Ok::<_, ScreenError>((backend, display))
    })
    .await??;
    let mut subscription = state
        .captures()
        .subscribe(&backend, &display.id, 1, sharing)?;
    let frame = subscription.fresh_frame(SCREENSHOT_WAIT).await?;
    drop(subscription);
    let source = (frame.width, frame.height);
    let encoded = blocking(move || pipeline::encode(&frame, &options)).await??;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(format.content_type()),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(value) = HeaderValue::from_str(&display.id) {
        headers.insert(HeaderName::from_static("x-screen-display"), value);
    }
    for (name, value) in [
        ("x-screen-width", encoded.width),
        ("x-screen-height", encoded.height),
        ("x-screen-source-width", source.0),
        ("x-screen-source-height", source.1),
    ] {
        headers.insert(HeaderName::from_static(name), HeaderValue::from(value));
    }
    Ok((headers, encoded.bytes).into_response())
}

#[derive(Deserialize)]
struct InputRequest {
    display: Option<String>,
    events: Vec<RequestEvent>,
}

async fn input(
    State(state): State<ScreenState>,
    body: Result<Json<InputRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let InputRequest { display, events } = json_body(body)?;
    let steps = input::expand(events).map_err(ApiError::Invalid)?;
    let admitted = state.admit_input();
    blocking(move || {
        let backend = state.backend()?;
        let display = state.opening(Ticket::Input(admitted), || {
            state.resolve_display(&backend, display.as_deref())
        })?;
        state.run_request(backend.as_ref(), &display.id, &steps, admitted)
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

async fn skydive(
    State(state): State<ScreenState>,
    body: Result<Json<SkydiveAction>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let action = json_body(body)?;
    if let SkydiveAction::Send { text } = &action
        && (text.trim().is_empty() || text.chars().count() > 10000 || text.contains('\0'))
    {
        return Err(ApiError::Invalid(
            "Skydive needs 1–10000 characters of instructions".into(),
        ));
    }
    let admitted = state.admit_input();
    let status = blocking(move || state.skydive(&action, admitted)).await??;
    Ok(Json(json!({ "status": status })))
}

#[derive(Deserialize)]
struct WakeRequest {
    display: Option<String>,
}

/// Turns a display that is off to save power on. It shows the screen and
/// types nothing, so it needs only sharing, and a release to view only
/// leaves it running.
async fn wake(
    State(state): State<ScreenState>,
    body: Result<Json<WakeRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let WakeRequest { display } = json_body(body)?;
    let sharing = state.admit_sharing();
    let woken = blocking(move || {
        let backend = state.backend()?;
        let display = state.opening(Ticket::Sharing(sharing), || {
            let display = state.resolve_display(&backend, display.as_deref())?;
            backend.wake(&display.id)?;
            Ok(display)
        })?;
        state.captures().retry(&display.id);
        Ok::<_, ScreenError>(())
    })
    .await?;
    match woken {
        Ok(()) => Ok(StatusCode::NO_CONTENT),
        Err(ScreenError::Unsupported) => Err(ApiError::Unsupported(CANNOT_WAKE)),
        Err(error) => Err(error.into()),
    }
}

#[derive(Deserialize)]
struct ReleaseRequest {
    scope: Release,
}

/// Sharing dropped: the TS server says so on every turn to off and on
/// control to view. Never fails for want of a backend.
async fn release(
    State(state): State<ScreenState>,
    body: Result<Json<ReleaseRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let ReleaseRequest { scope } = json_body(body)?;
    // Inline: short critical sections only, so a busy blocking pool never
    // delays the cancels or the answer.
    let torn_down = state.release(scope);
    let _ = tokio::time::timeout(RELEASE_WAIT, torn_down).await;
    Ok(StatusCode::NO_CONTENT)
}

async fn clipboard_get(
    State(state): State<ScreenState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let sharing = state.admit_sharing();
    let text = blocking(move || {
        let backend = state.backend()?;
        state.opening(Ticket::Sharing(sharing), || backend.clipboard_get())
    })
    .await??;
    Ok(Json(json!({ "text": text })))
}

#[derive(Deserialize)]
struct ClipboardText {
    text: String,
}

async fn clipboard_set(
    State(state): State<ScreenState>,
    body: Result<Json<ClipboardText>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ClipboardText { text } = json_body(body)?;
    if text.len() > MAX_CLIPBOARD {
        return Err(ApiError::Invalid(format!(
            "clipboard text is larger than {MAX_CLIPBOARD} bytes"
        )));
    }
    let sharing = state.admit_sharing();
    let text = blocking(move || {
        let backend = state.backend()?;
        state.opening(Ticket::Sharing(sharing), || backend.clipboard_set(&text))?;
        Ok::<_, ScreenError>(text)
    })
    .await??;
    Ok(Json(json!({ "text": text })))
}

/// The fake backend, for tests that drive the core over HTTP.
async fn fake(state: ScreenState) -> Result<Arc<FakeBackend>, ApiError> {
    blocking(move || state.fake())
        .await?
        .ok_or_else(|| ScreenError::Unsupported.into())
}

/// What the fake backend recorded.
async fn fake_events(State(state): State<ScreenState>) -> Result<Response, ApiError> {
    Ok(Json(fake(state).await?.events()).into_response())
}

#[derive(Deserialize)]
struct FakeDisplayQuery {
    display: Option<String>,
}

/// Ends the fake's open captures, of one display or all, as the person at a
/// computer would.
async fn fake_stop(
    State(state): State<ScreenState>,
    request: Result<Query<FakeDisplayQuery>, QueryRejection>,
) -> Result<StatusCode, ApiError> {
    let request = query(request)?;
    fake(state)
        .await?
        .stop_captures(request.display.as_deref())?;
    Ok(StatusCode::NO_CONTENT)
}

/// Switches one of the fake's displays (every display without one) off to
/// save power: its captures answer `SCREEN_DISPLAY_ASLEEP` until `/wake`.
async fn fake_sleep(
    State(state): State<ScreenState>,
    request: Result<Query<FakeDisplayQuery>, QueryRejection>,
) -> Result<StatusCode, ApiError> {
    let request = query(request)?;
    fake(state).await?.sleep(request.display.as_deref())?;
    Ok(StatusCode::NO_CONTENT)
}
