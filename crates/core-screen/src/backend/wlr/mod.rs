//! wlroots compositors (Hyprland, Sway, river…): screencopy, virtual pointer
//! and virtual keyboard.

use super::session::GraphicalSession;
use super::{BackendContext, OpenError, Opened};

/// `NotApplicable` when the compositor lacks the protocols, so selection
/// tries the portal next.
pub fn open(_session: &GraphicalSession, _context: &BackendContext) -> Opened {
    Err(OpenError::NotApplicable(
        "the wlroots backend is not built yet".into(),
    ))
}
