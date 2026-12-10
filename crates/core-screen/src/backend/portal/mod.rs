//! xdg-desktop-portal (GNOME, KDE Plasma): RemoteDesktop for input, the
//! Screenshot portal for frames.

use super::session::GraphicalSession;
use super::{BackendContext, OpenError, Opened};

/// `NotApplicable` when the desktop has no RemoteDesktop portal.
pub fn open(_session: &GraphicalSession, _context: &BackendContext) -> Opened {
    Err(OpenError::Unavailable(
        "Screen control through the desktop portal is not built yet".into(),
    ))
}
