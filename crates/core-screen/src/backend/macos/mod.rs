//! macOS: ScreenCaptureKit capture, CGEvent input.

use super::{BackendContext, OpenError, Opened};

pub fn open(_context: &BackendContext) -> Opened {
    Err(OpenError::Unavailable(
        "Screen control on macOS is not built yet".into(),
    ))
}
