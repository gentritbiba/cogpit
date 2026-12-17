//! Screen Recording and Accessibility, as TCC sees this process.
//!
//! TCC answers only "granted or not", so whether a missing grant is still
//! `Prompt` or already `Denied` is remembered here: once Cogpit has asked,
//! macOS does not show its prompt again.

use std::ffi::{c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use objc2_application_services::{
    AXIsProcessTrusted, AXIsProcessTrustedWithOptions, kAXTrustedCheckOptionPrompt,
};
use objc2_core_foundation::{CFBoolean, CFDictionary, CFString};
use objc2_core_graphics::{CGPreflightScreenCaptureAccess, CGRequestScreenCaptureAccess};

use crate::types::{BackendStatus, PermissionKind, PermissionState};

/// A granted Accessibility check holds this long, so a burst of input does
/// not ask TCC once per event.
const INPUT_CHECK_TTL: Duration = Duration::from_secs(1);

pub(super) struct Permissions {
    state_dir: Option<PathBuf>,
    /// The app TCC grants to: the outermost `.app` among this process's ancestors.
    app: String,
    /// Where to grant each permission on this macOS version.
    panes: Panes,
    asked_capture: AtomicBool,
    asked_input: AtomicBool,
    input_granted_at: Mutex<Option<Instant>>,
}

fn marker(kind: PermissionKind) -> &'static str {
    match kind {
        PermissionKind::Capture => "macos-asked-capture",
        PermissionKind::Input => "macos-asked-input",
    }
}

impl Permissions {
    pub fn new(state_dir: Option<PathBuf>) -> Self {
        let asked = |kind| {
            state_dir
                .as_deref()
                .is_some_and(|dir: &Path| dir.join(marker(kind)).exists())
        };
        Self {
            asked_capture: AtomicBool::new(asked(PermissionKind::Capture)),
            asked_input: AtomicBool::new(asked(PermissionKind::Input)),
            state_dir,
            app: responsible_app().unwrap_or_else(|| "Cogpit".into()),
            panes: Panes::for_version(super::macos_version().as_deref()),
            input_granted_at: Mutex::new(None),
        }
    }

    pub fn capture_granted(&self) -> bool {
        CGPreflightScreenCaptureAccess()
    }

    pub fn input_granted(&self) -> bool {
        let mut granted_at = self
            .input_granted_at
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if granted_at.is_some_and(|at| at.elapsed() < INPUT_CHECK_TTL) {
            return true;
        }
        // SAFETY: no arguments; answers for this process.
        let granted = unsafe { AXIsProcessTrusted() };
        *granted_at = granted.then(Instant::now);
        granted
    }

    fn asked(&self, kind: PermissionKind) -> &AtomicBool {
        match kind {
            PermissionKind::Capture => &self.asked_capture,
            PermissionKind::Input => &self.asked_input,
        }
    }

    fn state(&self, granted: bool, kind: PermissionKind) -> PermissionState {
        if granted {
            PermissionState::Granted
        } else if self.asked(kind).load(Ordering::SeqCst) {
            PermissionState::Denied
        } else {
            PermissionState::Prompt
        }
    }

    pub fn status(&self) -> BackendStatus {
        let capture = self.capture_granted();
        let input = self.input_granted();
        let mut reasons = Vec::new();
        if !capture {
            reasons.push(self.capture_reason());
        }
        if !input {
            reasons.push(self.input_reason());
        }
        BackendStatus {
            available: true,
            reason: (!reasons.is_empty()).then(|| reasons.join(" ")),
            capture: self.state(capture, PermissionKind::Capture),
            input: self.state(input, PermissionKind::Input),
            clipboard: true,
        }
    }

    /// Shows the macOS prompt; it appears only the first time Cogpit asks.
    pub fn request(&self, kind: PermissionKind) {
        self.asked(kind).store(true, Ordering::SeqCst);
        if let Some(dir) = &self.state_dir
            && let Err(error) = std::fs::write(dir.join(marker(kind)), b"")
        {
            tracing::debug!(%error, "could not remember the macOS permission request");
        }
        match kind {
            PermissionKind::Capture => {
                CGRequestScreenCaptureAccess();
            }
            PermissionKind::Input => {
                // SAFETY: an ApplicationServices constant, present since macOS 10.9.
                let prompt: &CFString = unsafe { kAXTrustedCheckOptionPrompt };
                let options = CFDictionary::<CFString, CFBoolean>::from_slices(
                    &[prompt],
                    &[CFBoolean::new(true)],
                );
                // SAFETY: the options map the prompt key to a CFBoolean, as documented.
                unsafe { AXIsProcessTrustedWithOptions(Some(options.as_opaque())) };
                *self
                    .input_granted_at
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            }
        }
    }

    pub fn capture_reason(&self) -> String {
        format!(
            "Allow {} to record the screen in {}, then restart Cogpit. {}",
            self.app,
            self.panes.capture,
            self.reset_hint()
        )
    }

    pub fn input_reason(&self) -> String {
        format!(
            "Allow {} to control the computer in {}. {}",
            self.app,
            self.panes.input,
            self.reset_hint()
        )
    }

    fn reset_hint(&self) -> String {
        if self.app == "Cogpit" {
            "If Cogpit is already on there, remove it from the list and add it again. This can happen when the app’s signing identity changes.".into()
        } else {
            format!(
                "Cogpit was started from {app}, so macOS gives this permission to {app}. If it is already on there, remove {app} from the list and add it again.",
                app = self.app
            )
        }
    }
}

#[derive(Debug, PartialEq)]
struct Panes {
    capture: &'static str,
    input: &'static str,
}

impl Panes {
    /// macOS 13 replaced System Preferences with System Settings; 15 renamed
    /// Screen Recording.
    fn for_version(version: Option<&str>) -> Self {
        let major = version
            .and_then(|version| version.split('.').next())
            .and_then(|major| major.parse::<u32>().ok());
        match major {
            Some(major) if major < 13 => Self {
                capture: "System Preferences → Security & Privacy → Privacy → Screen Recording",
                input: "System Preferences → Security & Privacy → Privacy → Accessibility",
            },
            Some(major) if major < 15 => Self {
                capture: "System Settings → Privacy & Security → Screen Recording",
                input: "System Settings → Privacy & Security → Accessibility",
            },
            _ => Self {
                capture: "System Settings → Privacy & Security → Screen & System Audio Recording",
                input: "System Settings → Privacy & Security → Accessibility",
            },
        }
    }
}

/// The name of the outermost app bundle on the way from this process up to
/// launchd: Cogpit.app for the desktop app (its core and helpers live inside
/// the bundle), the terminal app for `npx cogpit`.
fn responsible_app() -> Option<String> {
    let mut pid = std::process::id() as c_int;
    for _ in 0..64 {
        if let Some(app) = pid_path(pid).as_deref().and_then(outermost_app) {
            return Some(app);
        }
        match parent_pid(pid) {
            Some(parent) if parent > 1 => pid = parent,
            _ => return None,
        }
    }
    None
}

fn pid_path(pid: c_int) -> Option<String> {
    let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: `buffer` is writable for the length passed.
    let length = unsafe {
        libc::proc_pidpath(
            pid,
            buffer.as_mut_ptr().cast::<c_void>(),
            buffer.len() as u32,
        )
    };
    if length <= 0 {
        return None;
    }
    buffer.truncate(length as usize);
    String::from_utf8(buffer).ok()
}

fn parent_pid(pid: c_int) -> Option<c_int> {
    // SAFETY: `proc_bsdinfo` is plain data; zeroed is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as c_int;
    // SAFETY: `info` is writable for `size` bytes.
    let written = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
            size,
        )
    };
    (written == size).then_some(info.pbi_ppid as c_int)
}

fn outermost_app(path: &str) -> Option<String> {
    path.split('/')
        .find_map(|part| part.strip_suffix(".app"))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_outermost_bundle_names_the_app() {
        let cases = [
            (
                "/Applications/Cogpit.app/Contents/Resources/bin/cogpit-core",
                Some("Cogpit"),
            ),
            (
                "/Applications/Cogpit.app/Contents/Frameworks/Cogpit Helper.app/Contents/MacOS/Cogpit Helper",
                Some("Cogpit"),
            ),
            (
                "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
                Some("Terminal"),
            ),
            ("/usr/local/bin/node", None),
            ("/tmp/.app/x", None),
        ];
        for (path, app) in cases {
            assert_eq!(outermost_app(path).as_deref(), app, "{path}");
        }
    }

    #[test]
    fn the_settings_path_follows_the_macos_version() {
        let monterey = Panes::for_version(Some("12.3"));
        assert!(
            monterey
                .capture
                .starts_with("System Preferences → Security & Privacy")
        );
        assert!(monterey.capture.ends_with("Screen Recording"));
        assert!(monterey.input.ends_with("Privacy → Accessibility"));
        let sonoma = Panes::for_version(Some("14.7.1"));
        assert_eq!(
            sonoma.capture,
            "System Settings → Privacy & Security → Screen Recording"
        );
        let current = Panes::for_version(Some("26.1"));
        assert!(current.capture.ends_with("Screen & System Audio Recording"));
        assert_eq!(
            current.input,
            "System Settings → Privacy & Security → Accessibility"
        );
        assert_eq!(Panes::for_version(None), current);
        assert_eq!(Panes::for_version(Some("15.0")), current);
    }

    #[test]
    fn this_process_finds_its_ancestors() {
        let pid = std::process::id() as c_int;
        assert!(pid_path(pid).is_some_and(|path| path.starts_with('/')));
        assert!(parent_pid(pid).is_some_and(|parent| parent > 0));
    }

    #[test]
    fn missing_grants_are_a_prompt_until_asked() {
        let dir = tempfile::tempdir().unwrap();
        let permissions = Permissions::new(Some(dir.path().to_path_buf()));
        assert_eq!(
            permissions.state(false, PermissionKind::Capture),
            PermissionState::Prompt
        );
        permissions.asked_capture.store(true, Ordering::SeqCst);
        assert_eq!(
            permissions.state(false, PermissionKind::Capture),
            PermissionState::Denied
        );
        assert_eq!(
            permissions.state(true, PermissionKind::Capture),
            PermissionState::Granted
        );
        std::fs::write(dir.path().join(marker(PermissionKind::Input)), b"").unwrap();
        let reloaded = Permissions::new(Some(dir.path().to_path_buf()));
        assert_eq!(
            reloaded.state(false, PermissionKind::Input),
            PermissionState::Denied
        );
        assert!(reloaded.capture_reason().contains("Privacy & Security"));
        assert!(reloaded.input_reason().contains("remove"));
    }
}
