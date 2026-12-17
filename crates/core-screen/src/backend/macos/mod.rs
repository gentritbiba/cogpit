//! macOS: ScreenCaptureKit capture, CGEvent input, `NSPasteboard` text.
//!
//! macOS asks the person for two permissions, Screen Recording (capture) and
//! Accessibility (input). TCC grants them to the app responsible for the
//! core: Cogpit.app when the desktop app runs it, the terminal app when
//! `npx cogpit` does. Grants follow the app’s signing requirement.

#![allow(unsafe_code)]

mod capture;
mod display;
mod input;
mod permission;
mod power;
mod skydive;

use std::ffi::CStr;
use std::path::PathBuf;
use std::ptr;
use std::sync::{Arc, Mutex};

use objc2::rc::autoreleasepool;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::NSString;

use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::InputEvent;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo, PermissionKind};

use capture::ScreenCaptureKit;
use input::Injector;
use permission::Permissions;
use power::Activity;

pub fn open(context: &BackendContext) -> Opened {
    let sck = ScreenCaptureKit::load().map_err(OpenError::Unavailable)?;
    let state_dir = context.state_dir().ok().map(PathBuf::from);
    Ok(Arc::new(MacBackend {
        sck,
        permissions: Permissions::new(state_dir),
        injector: Mutex::new(None),
        clipboard: Mutex::new(()),
        activity: Activity::default(),
    }))
}

struct MacBackend {
    sck: ScreenCaptureKit,
    permissions: Permissions,
    /// Made on the first input: creating its HID event source makes TCC
    /// check Input Monitoring and event posting, which status alone must not.
    injector: Mutex<Option<Injector>>,
    /// Holds Cogpit's reads off its own clear-then-write of the pasteboard.
    clipboard: Mutex<()>,
    activity: Activity,
}

impl MacBackend {
    fn check_input(&self) -> Result<(), ScreenError> {
        if !self.permissions.input_granted() {
            return Err(ScreenError::Permission(self.permissions.input_reason()));
        }
        if display::screen_locked() {
            return Err(ScreenError::Locked(
                "This Mac is locked; unlock it at the computer to control it".into(),
            ));
        }
        Ok(())
    }
}

impl Backend for MacBackend {
    fn skydive(
        &self,
        action: &super::SkydiveAction,
        active: &dyn Fn() -> bool,
    ) -> Result<super::SkydiveStatus, ScreenError> {
        self.check_input()?;
        autoreleasepool(|_| skydive::run(action, active))
    }

    fn name(&self) -> &'static str {
        "macos"
    }

    fn status(&self) -> BackendStatus {
        self.permissions.status()
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        display::list()
    }

    fn open_capture(
        &self,
        display: &str,
        options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        if !self.permissions.capture_granted() {
            return Err(ScreenError::Permission(self.permissions.capture_reason()));
        }
        let target = display::find(display)?;
        display::awake(target.id)?;
        match self.sck.start(&target, options) {
            Ok(stream) => Ok(Box::new(stream)),
            Err(ScreenError::Permission(_)) => {
                Err(ScreenError::Permission(self.permissions.capture_reason()))
            }
            Err(error) => Err(error),
        }
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        self.check_input()?;
        let target = display::find(display)?;
        let mut injector = self
            .injector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        injector
            .get_or_insert_with(Injector::new)
            .inject(&target, event)
    }

    /// `IOPMAssertionDeclareUserActivity`, confirmed by `CGDisplayIsAsleep`.
    fn wake(&self, display: &str) -> Result<(), ScreenError> {
        let target = display::find(display)?;
        self.activity.declare(target.id)
    }

    fn release(&self) {
        self.activity.end();
    }

    fn shutdown(&self) {
        self.activity.end();
    }

    fn request_permission(&self, kind: PermissionKind) -> Result<BackendStatus, ScreenError> {
        self.permissions.request(kind);
        Ok(self.status())
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        let _serial = self
            .clipboard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(autoreleasepool(|_| {
            let pasteboard = NSPasteboard::generalPasteboard();
            // SAFETY: an AppKit constant, present since macOS 10.6.
            let kind = unsafe { NSPasteboardTypeString };
            pasteboard.stringForType(kind).map(|text| text.to_string())
        }))
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        let _serial = self
            .clipboard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let written = autoreleasepool(|_| {
            let pasteboard = NSPasteboard::generalPasteboard();
            // SAFETY: as in `clipboard_get`.
            let kind = unsafe { NSPasteboardTypeString };
            pasteboard.clearContents();
            pasteboard.setString_forType(&NSString::from_str(text), kind)
        });
        if written {
            Ok(())
        } else {
            Err(ScreenError::Other(
                "macOS did not accept the text for the clipboard".into(),
            ))
        }
    }
}

/// The macOS version, e.g. `15.1`.
fn macos_version() -> Option<String> {
    let mut buffer = [0u8; 32];
    let mut size = buffer.len();
    // SAFETY: `buffer` is writable for `size` bytes; no new value is set.
    let failed = unsafe {
        libc::sysctlbyname(
            c"kern.osproductversion".as_ptr(),
            buffer.as_mut_ptr().cast(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    } != 0;
    if failed {
        return None;
    }
    let version = CStr::from_bytes_until_nul(&buffer[..size.min(buffer.len())]).ok()?;
    version.to_str().ok().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::pipeline::{EncodeOptions, ImageFormat, encode};

    #[test]
    fn the_version_reads_as_numbers() {
        let version = macos_version().expect("sysctl answers on every macOS");
        let major: u32 = version.split('.').next().unwrap().parse().unwrap();
        assert!(major >= 11, "{version}");
    }

    #[test]
    fn displays_list_one_primary_with_pixel_sizes() {
        let displays = display::list().unwrap();
        assert_eq!(displays.iter().filter(|display| display.primary).count(), 1);
        for display in &displays {
            assert!(display.width > 0 && display.height > 0 && display.scale >= 1.0);
            let target = display::find(&display.id).unwrap();
            assert_eq!(
                (target.width, target.height),
                (display.width, display.height)
            );
        }
        assert!(matches!(
            display::find("4294967295"),
            Err(ScreenError::DisplayNotFound(_))
        ));
        assert!(matches!(
            display::find("main"),
            Err(ScreenError::DisplayNotFound(_))
        ));
    }

    /// Reports what this Mac gives the backend: run it on a Mac with
    /// `cargo test -p core-screen -- --ignored --nocapture macos_probe`.
    /// Reads permissions, lists displays and, when Screen Recording is
    /// granted, saves one capture of each display as PNG in
    /// `COGPIT_SCREEN_PROBE_DIR` (default: the temp dir). Never injects input
    /// or writes the clipboard.
    #[test]
    #[ignore = "needs a Mac desktop; prints what it finds"]
    fn macos_probe() {
        let data = tempfile::tempdir().unwrap();
        let context = BackendContext::new(data.path());
        let opened = std::time::Instant::now();
        let backend = match open(&context) {
            Ok(backend) => backend,
            Err(error) => panic!("the macOS backend did not open: {error:?}"),
        };
        println!("open: {:?}", opened.elapsed());
        println!("macOS {}", macos_version().unwrap_or_default());
        let status = backend.status();
        println!("status: {status:#?}");
        let displays = backend.displays().unwrap();
        println!("displays: {displays:#?}");
        let has_text = backend.clipboard_get().unwrap().is_some();
        println!("clipboard holds text: {has_text}");
        println!("screen locked: {}", display::screen_locked());

        let out = std::env::var_os("COGPIT_SCREEN_PROBE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        for display in &displays {
            let started = Instant::now();
            let mut capture =
                match backend.open_capture(&display.id, &CaptureOptions { cursor: true }) {
                    Ok(capture) => capture,
                    Err(error) => {
                        println!("display {}: capture did not open: {error:?}", display.id);
                        continue;
                    }
                };
            println!(
                "display {}: stream started in {:?}",
                display.id,
                started.elapsed()
            );
            let frame = loop {
                match capture.next_frame(Duration::from_millis(250)) {
                    Ok(Some(frame)) => break frame,
                    Ok(None) if started.elapsed() < Duration::from_secs(10) => continue,
                    Ok(None) => panic!("display {}: no frame within 10 s", display.id),
                    Err(error) => panic!("display {}: capture failed: {error:?}", display.id),
                }
            };
            println!(
                "display {}: first frame {}x{} stride {} after {:?}",
                display.id,
                frame.width,
                frame.height,
                frame.stride,
                started.elapsed()
            );
            frame.validate().unwrap();
            assert_eq!((frame.width, frame.height), (display.width, display.height));
            let mut later = 0;
            let window = Instant::now();
            while window.elapsed() < Duration::from_secs(2) {
                if capture
                    .next_frame(Duration::from_millis(250))
                    .unwrap()
                    .is_some()
                {
                    later += 1;
                }
            }
            println!("display {}: {later} more frames in 2 s", display.id);
            let png = encode(
                &frame,
                &EncodeOptions {
                    max_width: frame.width,
                    max_height: frame.height,
                    format: ImageFormat::Png,
                },
            )
            .unwrap();
            let path = Path::new(&out).join(format!("macos-probe-{}.png", display.id));
            std::fs::write(&path, &png.bytes).unwrap();
            println!("display {}: saved {}", display.id, path.display());
            let stopping = Instant::now();
            drop(capture);
            println!(
                "display {}: stopped in {:?}",
                display.id,
                stopping.elapsed()
            );
        }
    }
}
