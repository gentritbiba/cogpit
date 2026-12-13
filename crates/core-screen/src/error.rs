//! Errors, and how the routes answer them: JSON `{ error, code }`.

use std::fmt;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;

/// What a backend reports when it cannot do what was asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenError {
    /// No usable backend, or it lost its display server. Says why.
    Unavailable(String),
    /// The OS has not granted capture or input to this process. Says how to grant it.
    Permission(String),
    /// No display with this id.
    DisplayNotFound(String),
    /// The person at that computer ended the capture with the system's own
    /// control (the macOS menu-bar indicator, a desktop's stop sharing). Never
    /// retried: it withdraws consent.
    Stopped(String),
    /// The secure desktop (UAC, lock screen) or a lock screen is showing.
    Locked(String),
    /// The display is switched off to save power; `POST /wake` turns it on.
    Asleep(String),
    /// This backend cannot do that at all.
    Unsupported,
    Other(String),
}

impl ScreenError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable(_) | Self::Other(_) => "SCREEN_UNAVAILABLE",
            Self::Permission(_) => "SCREEN_PERMISSION",
            Self::DisplayNotFound(_) => "SCREEN_DISPLAY_NOT_FOUND",
            Self::Stopped(_) => "SCREEN_STOPPED",
            Self::Locked(_) => "SCREEN_LOCKED",
            Self::Asleep(_) => "SCREEN_DISPLAY_ASLEEP",
            Self::Unsupported => "SCREEN_UNSUPPORTED",
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            Self::Unavailable(_) | Self::Other(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Permission(_) => StatusCode::FORBIDDEN,
            Self::DisplayNotFound(_) => StatusCode::NOT_FOUND,
            Self::Stopped(_) | Self::Locked(_) | Self::Asleep(_) => StatusCode::CONFLICT,
            Self::Unsupported => StatusCode::NOT_IMPLEMENTED,
        }
    }
}

impl fmt::Display for ScreenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(reason)
            | Self::Permission(reason)
            | Self::Stopped(reason)
            | Self::Locked(reason)
            | Self::Asleep(reason)
            | Self::Other(reason) => f.write_str(reason),
            Self::DisplayNotFound(id) => write!(f, "There is no display \"{id}\""),
            Self::Unsupported => f.write_str("This screen backend cannot do that"),
        }
    }
}

impl std::error::Error for ScreenError {}

/// A route's error: a backend's, or a request the crate refused.
#[derive(Debug)]
pub(crate) enum ApiError {
    Screen(ScreenError),
    Invalid(String),
    /// `SCREEN_UNSUPPORTED`, saying what the route cannot do here.
    Unsupported(&'static str),
}

impl ApiError {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Screen(error) => error.code(),
            Self::Invalid(_) => "INVALID_REQUEST",
            Self::Unsupported(_) => ScreenError::Unsupported.code(),
        }
    }

    pub(crate) fn message(&self) -> String {
        match self {
            Self::Screen(error) => error.to_string(),
            Self::Invalid(message) => message.clone(),
            Self::Unsupported(message) => (*message).to_owned(),
        }
    }
}

impl From<ScreenError> for ApiError {
    fn from(error: ScreenError) -> Self {
        Self::Screen(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Screen(error) => error.status(),
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::Unsupported(_) => ScreenError::Unsupported.status(),
        };
        let body = json!({ "error": self.message(), "code": self.code() });
        (status, Json(body)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_error_maps_to_its_documented_code_and_status() {
        let cases = [
            (
                ScreenError::Unavailable("x".into()),
                "SCREEN_UNAVAILABLE",
                503,
            ),
            (ScreenError::Other("x".into()), "SCREEN_UNAVAILABLE", 503),
            (
                ScreenError::Permission("x".into()),
                "SCREEN_PERMISSION",
                403,
            ),
            (
                ScreenError::DisplayNotFound("x".into()),
                "SCREEN_DISPLAY_NOT_FOUND",
                404,
            ),
            (ScreenError::Stopped("x".into()), "SCREEN_STOPPED", 409),
            (ScreenError::Locked("x".into()), "SCREEN_LOCKED", 409),
            (
                ScreenError::Asleep("x".into()),
                "SCREEN_DISPLAY_ASLEEP",
                409,
            ),
            (ScreenError::Unsupported, "SCREEN_UNSUPPORTED", 501),
        ];
        for (error, code, status) in cases {
            assert_eq!(error.code(), code);
            assert_eq!(error.status().as_u16(), status);
        }
        assert_eq!(ApiError::Invalid("bad".into()).code(), "INVALID_REQUEST");
        let unsupported = ApiError::Unsupported("cannot here").into_response();
        assert_eq!(unsupported.status().as_u16(), 501);
        assert_eq!(ApiError::Unsupported("x").code(), "SCREEN_UNSUPPORTED");
    }
}
