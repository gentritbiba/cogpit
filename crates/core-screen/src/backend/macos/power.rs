//! Waking the displays: Cogpit declares the person active, as their own
//! input would. That turns the displays on and restarts the idle timer, and
//! the displays sleep again by the person's own settings.

use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use objc2_core_foundation::CFString;
use objc2_core_graphics::{CGDirectDisplayID, CGDisplayIsAsleep};

use crate::error::ScreenError;

/// `kIOPMUserActiveLocal`: a person at the computer, so the displays come on.
const USER_ACTIVE_LOCAL: u32 = 0;
const IO_RETURN_SUCCESS: i32 = 0;
const NO_ASSERTION: u32 = 0;
/// How long waking waits for the display to report it is awake.
const CONFIRM: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(50);

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMAssertionDeclareUserActivity(name: &CFString, kind: u32, assertion: *mut u32) -> i32;
    fn IOPMAssertionRelease(assertion: u32) -> i32;
}

/// The user-activity assertion, reported again on each wake and released
/// when sharing goes off or the core stops.
#[derive(Default)]
pub(super) struct Activity(Mutex<u32>);

impl Activity {
    fn assertion(&self) -> MutexGuard<'_, u32> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Wakes the displays; returns once `display` is awake, or after
    /// [`CONFIRM`].
    pub fn declare(&self, display: CGDirectDisplayID) -> Result<(), ScreenError> {
        let name = CFString::from_static_str("Cogpit: waking the display to show it");
        let declared = {
            let mut assertion = self.assertion();
            // SAFETY: `name` is a valid CFString and `assertion` a valid out
            // pointer; a known id reports activity on the same assertion.
            unsafe { IOPMAssertionDeclareUserActivity(&name, USER_ACTIVE_LOCAL, &mut *assertion) }
        };
        if declared != IO_RETURN_SUCCESS {
            return Err(ScreenError::Other(format!(
                "macOS did not wake the display (IOReturn {declared:#x})"
            )));
        }
        let deadline = Instant::now() + CONFIRM;
        while CGDisplayIsAsleep(display) && Instant::now() < deadline {
            std::thread::sleep(POLL);
        }
        Ok(())
    }

    pub fn end(&self) {
        let mut assertion = self.assertion();
        if *assertion != NO_ASSERTION {
            // SAFETY: an id IOPMAssertionDeclareUserActivity returned.
            unsafe { IOPMAssertionRelease(*assertion) };
            *assertion = NO_ASSERTION;
        }
    }
}
