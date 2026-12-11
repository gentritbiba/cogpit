//! Windows: DXGI Desktop Duplication with a GDI fallback, `SendInput` and
//! the Win32 clipboard. The core becomes per-monitor-v2 DPI aware when the
//! backend opens, so every coordinate here is a physical pixel of the
//! virtual desktop.
//!
//! The secure desktop (UAC, the lock screen, Ctrl+Alt+Del) is out of a user
//! process's reach: capture and input answer `ScreenError::Locked` while it
//! shows. UIPI drops input aimed at elevated windows from a non-elevated
//! Cogpit while `SendInput` reports success, which nothing can detect.

#![allow(unsafe_code)]

mod clipboard;
mod displays;
mod dxgi;
mod gdi;
mod input;
mod logic;

use std::sync::Arc;

use super::{Backend, BackendContext, Capture, OpenError, Opened};
use crate::error::ScreenError;
use crate::input::InputEvent;
use crate::types::{BackendStatus, CaptureOptions, DisplayInfo};

const SERVICE: &str = "Cogpit runs as a Windows service, which cannot see or control a desktop; start Cogpit from your Windows session";

pub fn open(_context: &BackendContext) -> Opened {
    displays::become_dpi_aware().map_err(OpenError::Unavailable)?;
    if displays::in_service_session() {
        return Err(OpenError::Unavailable(SERVICE.into()));
    }
    if displays::monitors().is_empty() {
        return Err(OpenError::Unavailable(
            "Windows reports no displays in this session".into(),
        ));
    }
    Ok(Arc::new(WindowsBackend))
}

struct WindowsBackend;

impl Backend for WindowsBackend {
    fn name(&self) -> &'static str {
        "windows"
    }

    fn status(&self) -> BackendStatus {
        BackendStatus::ready(true)
    }

    fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
        Ok(displays::list())
    }

    fn open_capture(
        &self,
        display: &str,
        options: &CaptureOptions,
    ) -> Result<Box<dyn Capture>, ScreenError> {
        displays::find(display)?;
        input::reachable()?;
        match dxgi::DxgiCapture::open(display, options.cursor) {
            Ok(capture) => Ok(Box::new(capture)),
            Err(dxgi::OpenFailure::Fallback(reason)) => {
                let id = display;
                tracing::info!(display = id, %reason, "capturing with GDI");
                Ok(Box::new(gdi::GdiCapture::new(display, options.cursor)))
            }
            Err(dxgi::OpenFailure::Error(error)) => Err(error),
        }
    }

    fn inject(&self, display: &str, event: &InputEvent) -> Result<(), ScreenError> {
        input::inject(display, event)
    }

    fn wake(&self, display: &str) -> Result<(), ScreenError> {
        input::wake(display)
    }

    fn clipboard_get(&self) -> Result<Option<String>, ScreenError> {
        clipboard::get()
    }

    fn clipboard_set(&self, text: &str) -> Result<(), ScreenError> {
        clipboard::set(text)
    }
}

/// Run on a Windows desktop with `cargo test -p core-screen -- --ignored windows`.
/// They capture the screen, move the pointer, press Shift and replace the
/// clipboard of the session they run in.
#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::input::Action;
    use crate::keys::Key;

    fn backend() -> Arc<dyn Backend> {
        let context = BackendContext::new(std::path::Path::new("."));
        open(&context).unwrap_or_else(|error| panic!("the backend did not open: {error:?}"))
    }

    fn primary(backend: &dyn Backend) -> DisplayInfo {
        backend
            .displays()
            .unwrap()
            .into_iter()
            .find(|display| display.primary)
            .expect("no primary display")
    }

    #[test]
    #[ignore = "needs a Windows desktop"]
    fn windows_is_per_monitor_dpi_aware_after_opening() {
        backend();
        assert!(displays::is_per_monitor_aware());
    }

    #[test]
    #[ignore = "needs a Windows desktop"]
    fn windows_lists_displays_with_one_primary() {
        let displays = backend().displays().unwrap();
        assert!(!displays.is_empty());
        assert_eq!(displays.iter().filter(|d| d.primary).count(), 1);
        for display in &displays {
            assert!(display.id.starts_with(r"\\.\DISPLAY"), "{display:?}");
            assert!(display.width > 0 && display.height > 0 && display.scale >= 1.0);
        }
        eprintln!("{displays:#?}");
    }

    #[test]
    #[ignore = "needs a Windows desktop"]
    fn windows_captures_every_display_at_its_size() {
        let backend = backend();
        for display in backend.displays().unwrap() {
            let options = CaptureOptions { cursor: true };
            let mut capture = backend.open_capture(&display.id, &options).unwrap();
            let frame = capture
                .next_frame(Duration::from_secs(2))
                .unwrap()
                .expect("the first call returned no frame");
            frame.validate().unwrap();
            assert_eq!((frame.width, frame.height), (display.width, display.height));
            let lit = frame.data.iter().any(|&byte| byte != 0);
            assert!(lit, "{} captured all black", display.id);
        }
    }

    #[test]
    #[ignore = "needs a Windows desktop"]
    fn windows_gdi_captures_the_primary_display() {
        let backend = backend();
        let display = primary(&*backend);
        let mut capture = gdi::GdiCapture::new(&display.id, true);
        let frame = capture.next_frame(Duration::from_secs(1)).unwrap().unwrap();
        assert_eq!((frame.width, frame.height), (display.width, display.height));
    }

    #[test]
    #[ignore = "needs a Windows desktop; moves the pointer"]
    fn windows_moves_the_pointer_to_the_pixel_asked_for() {
        let backend = backend();
        for display in backend.displays().unwrap() {
            for (x, y) in [(0.0, 0.0), (0.5, 0.5), (1.0, 1.0), (0.25, 0.75)] {
                backend
                    .inject(&display.id, &InputEvent::Move { x, y })
                    .unwrap();
                let expected = (
                    display.x + crate::input::to_pixel(x, display.width) as i32,
                    display.y + crate::input::to_pixel(y, display.height) as i32,
                );
                assert_eq!(
                    input::cursor_position(),
                    expected,
                    "{} at {x},{y}",
                    display.id
                );
            }
        }
    }

    #[test]
    #[ignore = "needs a Windows desktop; presses Shift"]
    fn windows_presses_keys_by_scan_code() {
        let backend = backend();
        let display = primary(&*backend);
        let shift = |action| InputEvent::Key {
            code: Key::ShiftLeft,
            action,
        };
        backend.inject(&display.id, &shift(Action::Down)).unwrap();
        assert!(input::is_down(0xA0), "VK_LSHIFT is not down");
        backend.inject(&display.id, &shift(Action::Up)).unwrap();
        assert!(!input::is_down(0xA0), "VK_LSHIFT is still down");
    }

    #[test]
    #[ignore = "needs a Windows desktop; replaces the clipboard"]
    fn windows_clipboard_round_trips_unicode() {
        let backend = backend();
        let text = "héllo ✓\nsecond line 😀";
        backend.clipboard_set(text).unwrap();
        assert_eq!(backend.clipboard_get().unwrap().as_deref(), Some(text));
    }
}
