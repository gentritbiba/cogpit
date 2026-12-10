//! X11: RandR monitors, MIT-SHM capture, XFixes cursor, XTest input.

use super::session::GraphicalSession;
use super::{BackendContext, OpenError, Opened};

pub fn open(_session: &GraphicalSession, _context: &BackendContext) -> Opened {
    Err(OpenError::Unavailable(
        "Screen control for X11 desktops is not built yet".into(),
    ))
}
