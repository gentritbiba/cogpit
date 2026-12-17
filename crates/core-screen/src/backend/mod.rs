//! The platform layer: one [`Backend`] per way of reaching a desktop, and the
//! choice of which one this machine uses.
//!
//! Contract for every backend:
//! - Calls block. The crate makes them from its own threads or
//!   `spawn_blocking`, concurrently: a capture thread may run while input and
//!   status calls arrive. Nothing may block much longer than asked (`open`
//!   and `status` return within a few seconds; `next_frame` within its timeout).
//! - Input arrives as primitives only ([`InputEvent`]), with coordinates
//!   normalized to the display's captured frame (`input::to_pixel` maps them).
//!   Keys come as [`crate::keys::Key`]: the evdev column is in `keys/mod.rs`,
//!   macOS and Windows have `keys/mac.rs` and `keys/win.rs`.
//! - Clipboard is plain text over the platform's own protocol (X11
//!   selections, Wayland data control, the portal, `NSPasteboard`, the Win32
//!   clipboard): no clipboard crate, nothing that links a C library on Linux.
//!   `clipboard_get` returns `Ok(None)` when it holds no text; `clipboard_set`
//!   keeps offering the text until another program takes the clipboard.
//! - State that must outlive the process (the portal's restore token) goes
//!   in [`BackendContext::state_dir`].
//! - Unsafe code is allowed only inside `backend/<platform>/` modules; each
//!   opts in with an inner `allow` attribute (`tests/unsafe_scope.rs`).

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::error::ScreenError;
use crate::input::InputEvent;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, Frame, PermissionKind};

pub mod fake;

#[cfg(target_os = "linux")]
pub mod session;

#[cfg(target_os = "linux")]
mod x11;

#[cfg(target_os = "linux")]
mod wlr;

#[cfg(target_os = "linux")]
mod portal;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(windows)]
mod windows;

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum SkydiveAction {
    Status,
    Send { text: String },
}

#[derive(serde::Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum SkydiveStatus {
    Closed,
    Hidden,
    Ready,
    Draft,
    Working,
    Unknown,
}

pub trait Backend: Send + Sync + 'static {
    /// `x11`, `wlr`, `portal`, `macos`, `windows` or `fake`.
    fn name(&self) -> &'static str;
    fn status(&self) -> BackendStatus;
    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError>;
    /// The displays known now, without starting a platform session, opening
    /// a capture or prompting; `/status` uses it unless asked for `live`.
    fn known_displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        self.displays()
    }
    fn open_capture(
        &self,
        display: &str,
        options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError>;
    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError>;
    /// Asks the OS for a permission (the macOS prompt, the portal dialog) and
    /// returns the status after it answered.
    fn request_permission(&self, _kind: PermissionKind) -> Result<BackendStatus, ScreenError> {
        Ok(self.status())
    }
    fn skydive(
        &self,
        _action: &SkydiveAction,
        _active: &dyn Fn() -> bool,
    ) -> Result<SkydiveStatus, ScreenError> {
        Err(ScreenError::Other(
            "Skydive requires the macOS screen backend".into(),
        ))
    }
    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        Err(ScreenError::Unsupported)
    }
    fn clipboard_set(&self, _text: &str) -> Result<(), ScreenError> {
        Err(ScreenError::Unsupported)
    }
    /// Ends what the backend keeps open on the desktop, once, when the core
    /// stops normally and its captures have closed. Bounded. A killed core
    /// never calls it.
    fn shutdown(&self) {}
    /// Sharing went off (`POST /release`, scope `all`) and its captures have
    /// closed: end every platform session the desktop shows as shared and
    /// forget a stop the platform reported, which has been honoured. The
    /// next request opens again. Bounded.
    fn release(&self) {}
    /// Turns `display` on when it is switched off to save power (and resets
    /// the idle timer where the platform has one), so it can be captured.
    /// Returns once the platform confirms, or after about two seconds.
    fn wake(&self, _display: &str) -> Result<(), ScreenError> {
        Err(ScreenError::Unsupported)
    }
}

pub trait Capture: Send {
    /// The next frame that differs from the last one returned, or `Ok(None)`
    /// when nothing changed within `timeout`. The first call always returns
    /// a frame. Dropping the capture stops it.
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError>;
}

/// What selection gives a backend when it opens it.
#[derive(Debug, Clone)]
pub struct BackendContext {
    state_dir: PathBuf,
}

impl BackendContext {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            state_dir: data_dir.join("screen"),
        }
    }

    /// `<dataDir>/screen/`, created (owner-only) on first use.
    pub fn state_dir(&self) -> io::Result<&Path> {
        if !self.state_dir.is_dir() {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            builder.create(&self.state_dir)?;
        }
        Ok(&self.state_dir)
    }
}

/// Why a backend did not open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// It does not apply here (not a wlroots compositor); selection tries the next.
    NotApplicable(String),
    /// It applies but cannot run; selection stops and reports this reason.
    Unavailable(String),
}

pub type Opened = Result<Arc<dyn Backend>, OpenError>;

/// The outcome of selection.
pub enum Selected {
    Ready {
        backend: Arc<dyn Backend>,
        /// Set when it is the fake, so tests can read what it recorded.
        fake: Option<Arc<fake::FakeBackend>>,
    },
    Unavailable {
        /// The backend that would serve this machine, when one is known.
        backend: Option<&'static str>,
        reason: String,
    },
}

#[cfg(target_os = "linux")]
const NO_SESSION: &str = "Cogpit runs outside your desktop session; start it from your desktop or as a user service of your session";

/// Picks the backend for this machine, or the one `forced` names (tests and
/// the dev switch). Blocks while backends probe the desktop.
pub fn select(forced: Option<&str>, context: &BackendContext) -> Selected {
    match forced {
        Some("fake") => {
            let fake = Arc::new(fake::FakeBackend::new());
            Selected::Ready {
                backend: fake.clone(),
                fake: Some(fake),
            }
        }
        Some(name) => open_named(name, context),
        None => detect(context),
    }
}

fn settle(name: &'static str, opened: Opened) -> Selected {
    match opened {
        Ok(backend) => Selected::Ready {
            backend,
            fake: None,
        },
        Err(OpenError::NotApplicable(reason) | OpenError::Unavailable(reason)) => {
            Selected::Unavailable {
                backend: Some(name),
                reason,
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn detect(context: &BackendContext) -> Selected {
    let session = session::GraphicalSession::discover();
    if session.wayland.is_some() {
        return match wlr::open(&session, context) {
            Err(OpenError::NotApplicable(_)) => match portal::open(&session, context) {
                Err(OpenError::NotApplicable(reason)) => Selected::Unavailable {
                    backend: Some("portal"),
                    reason: format!(
                        "This Wayland desktop offers neither wlroots screen copy nor the remote desktop portal: {reason}"
                    ),
                },
                opened => settle("portal", opened),
            },
            opened => settle("wlr", opened),
        };
    }
    if session.x11.is_some() {
        return settle("x11", x11::open(&session, context));
    }
    Selected::Unavailable {
        backend: None,
        reason: NO_SESSION.into(),
    }
}

#[cfg(target_os = "macos")]
fn detect(context: &BackendContext) -> Selected {
    settle("macos", macos::open(context))
}

#[cfg(windows)]
fn detect(context: &BackendContext) -> Selected {
    settle("windows", windows::open(context))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn detect(_context: &BackendContext) -> Selected {
    Selected::Unavailable {
        backend: None,
        reason: "Screen control is not available on this operating system".into(),
    }
}

fn open_named(name: &str, context: &BackendContext) -> Selected {
    #[cfg(target_os = "linux")]
    {
        let session = || session::GraphicalSession::discover();
        match name {
            "x11" => return settle("x11", x11::open(&session(), context)),
            "wlr" => return settle("wlr", wlr::open(&session(), context)),
            "portal" => return settle("portal", portal::open(&session(), context)),
            _ => {}
        }
    }
    #[cfg(target_os = "macos")]
    if name == "macos" {
        return settle("macos", macos::open(context));
    }
    #[cfg(windows)]
    if name == "windows" {
        return settle("windows", windows::open(context));
    }
    let _ = context;
    Selected::Unavailable {
        backend: None,
        reason: format!("The screen backend \"{name}\" does not exist on this platform"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fake_is_chosen_by_name() {
        let context = BackendContext::new(Path::new("/nonexistent"));
        let Selected::Ready { backend, fake } = select(Some("fake"), &context) else {
            panic!("the fake did not open");
        };
        assert_eq!(backend.name(), "fake");
        assert!(fake.is_some());
    }

    #[test]
    fn an_unknown_name_is_unavailable_with_a_reason() {
        let context = BackendContext::new(Path::new("/nonexistent"));
        let Selected::Unavailable { backend, reason } = select(Some("vnc"), &context) else {
            panic!("an unknown backend opened");
        };
        assert_eq!(backend, None);
        assert!(reason.contains("\"vnc\""));
    }

    #[test]
    fn the_state_dir_is_created_owner_only() {
        let data = tempfile::tempdir().unwrap();
        let context = BackendContext::new(data.path());
        let dir = context.state_dir().unwrap().to_path_buf();
        assert_eq!(dir, data.path().join("screen"));
        assert!(dir.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        context.state_dir().unwrap();
    }
}
