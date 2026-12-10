//! Windows: DXGI Desktop Duplication (GDI fallback), SendInput.

use super::{BackendContext, OpenError, Opened};

pub fn open(_context: &BackendContext) -> Opened {
    Err(OpenError::Unavailable(
        "Screen control on Windows is not built yet".into(),
    ))
}
