//! The crate's state for the core's lifetime: which backend serves this
//! machine, the running captures, and the lock that keeps one caller's input
//! from interleaving with another's.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::backend::fake::FakeBackend;
use crate::backend::{self, Backend, BackendContext, Selected};
use crate::error::ScreenError;
use crate::input::{Held, Step};
use crate::pipeline::capture::Captures;
use crate::types::{DisplayInfo, PermissionKind, PermissionState};

/// Selection probes the desktop again at most this often while it is unavailable.
const REPROBE_AFTER: Duration = Duration::from_secs(1);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);
const STOPPING: &str = "Cogpit is stopping";

#[derive(Debug, Clone, Default)]
pub struct ScreenConfig {
    /// Cogpit's data directory; backends keep state in its `screen/`.
    pub data_dir: PathBuf,
    /// Forces a backend by name (`fake` for tests and the dev switch).
    pub backend: Option<String>,
}

enum Selection {
    Ready {
        backend: Arc<dyn Backend>,
        fake: Option<Arc<FakeBackend>>,
    },
    Unavailable {
        backend: Option<&'static str>,
        reason: String,
        probed: Instant,
    },
}

/// The selected backend, or which one was tried and why it is unavailable.
type Answer = Result<Arc<dyn Backend>, (Option<&'static str>, String)>;

impl Selection {
    fn answer(&self) -> Answer {
        match self {
            Self::Ready { backend, .. } => Ok(backend.clone()),
            Self::Unavailable {
                backend, reason, ..
            } => Err((*backend, reason.clone())),
        }
    }
}

#[derive(Clone)]
pub struct ScreenState {
    inner: Arc<Inner>,
}

struct Inner {
    config: ScreenConfig,
    selection: Mutex<Option<Selection>>,
    /// Held while probing, so probes run one at a time without holding
    /// `selection`, which shutdown takes the backend out of at once.
    probing: Mutex<()>,
    /// Set by [`ScreenState::shutdown`]: nothing probes the desktop after.
    stopped: AtomicBool,
    pub(crate) captures: Captures,
    input: Mutex<()>,
}

/// `GET /status`, and the stream's `hello`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct StatusBody {
    pub platform: &'static str,
    pub backend: Option<&'static str>,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub displays: Vec<DisplayInfo>,
    pub permissions: Permissions,
    pub clipboard: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct Permissions {
    pub capture: PermissionState,
    pub input: PermissionState,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ScreenState {
    /// Nothing probes the desktop until the first request needs it.
    pub fn new(config: ScreenConfig) -> Self {
        Self {
            inner: Arc::new(Inner {
                config,
                selection: Mutex::new(None),
                probing: Mutex::new(()),
                stopped: AtomicBool::new(false),
                captures: Captures::default(),
                input: Mutex::new(()),
            }),
        }
    }

    /// Stops every capture, then lets the backend end what it keeps open on
    /// the desktop. Nothing probes after, and a probe under way never holds
    /// it up. Blocks for about a second for the captures, then for the
    /// backend's own bounded shutdown.
    pub fn shutdown(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        self.inner.captures.close(SHUTDOWN_GRACE);
        let selection = lock(&self.inner.selection).take();
        if let Some(Selection::Ready { backend, .. }) = selection {
            backend.shutdown();
        }
    }

    /// The fake backend, when the config chose it. Never probes the desktop.
    pub fn fake(&self) -> Option<Arc<FakeBackend>> {
        if self.inner.config.backend.as_deref() != Some("fake") {
            return None;
        }
        let _ = self.select();
        match lock(&self.inner.selection).as_ref() {
            Some(Selection::Ready { fake, .. }) => fake.clone(),
            _ => None,
        }
    }

    pub(crate) fn captures(&self) -> &Captures {
        &self.inner.captures
    }

    /// The backend, probing for one if there is none yet. Blocks.
    pub(crate) fn backend(&self) -> Result<Arc<dyn Backend>, ScreenError> {
        match self.select() {
            Ok(backend) => Ok(backend),
            Err((_, reason)) => Err(ScreenError::Unavailable(reason)),
        }
    }

    fn select(&self) -> Answer {
        if let Some(current) = self.current() {
            return current;
        }
        let _probing = lock(&self.inner.probing);
        // Another caller may have probed while this one waited.
        if let Some(current) = self.current() {
            return current;
        }
        self.publish(self.probe())
    }

    /// The selection, unless there is none or it is time to probe again.
    fn current(&self) -> Option<Answer> {
        let selection = lock(&self.inner.selection);
        if self.inner.stopped.load(Ordering::SeqCst) {
            return Some(Err((None, STOPPING.into())));
        }
        match selection.as_ref()? {
            Selection::Unavailable { probed, .. } if probed.elapsed() >= REPROBE_AFTER => None,
            selected => Some(selected.answer()),
        }
    }

    /// Keeps what a probe found, unless the core began stopping meanwhile:
    /// then a backend it opened is shut down at once.
    fn publish(&self, probed: Selection) -> Answer {
        let mut selection = lock(&self.inner.selection);
        if self.inner.stopped.load(Ordering::SeqCst) {
            drop(selection);
            if let Selection::Ready { backend, .. } = probed {
                backend.shutdown();
            }
            return Err((None, STOPPING.into()));
        }
        selection.insert(probed).answer()
    }

    fn probe(&self) -> Selection {
        let config = &self.inner.config;
        let context = BackendContext::new(&config.data_dir);
        match backend::select(config.backend.as_deref(), &context) {
            Selected::Ready { backend, fake } => {
                tracing::info!(backend = backend.name(), "screen backend ready");
                Selection::Ready { backend, fake }
            }
            Selected::Unavailable { backend, reason } => {
                tracing::info!(?backend, %reason, "screen unavailable");
                Selection::Unavailable {
                    backend,
                    reason,
                    probed: Instant::now(),
                }
            }
        }
    }

    /// Drops a backend that lost its desktop (the compositor restarted, the X
    /// server went away), so the next call probes again.
    fn forget(&self, lost: &Arc<dyn Backend>) {
        let mut selection = lock(&self.inner.selection);
        if let Some(Selection::Ready { backend, .. }) = selection.as_ref()
            && Arc::ptr_eq(backend, lost)
        {
            *selection = None;
            self.inner.captures.stop_all();
        }
    }

    /// What `GET /status` answers. Blocks.
    pub(crate) fn status(&self) -> StatusBody {
        let mut backend = self.select();
        if let Ok(current) = &backend
            && !current.status().available
            && self.inner.config.backend.is_none()
        {
            self.forget(current);
            backend = self.select();
        }
        let backend = match backend {
            Ok(backend) => backend,
            Err((name, reason)) => {
                return StatusBody {
                    platform: std::env::consts::OS,
                    backend: name,
                    available: false,
                    reason: Some(reason),
                    displays: Vec::new(),
                    permissions: Permissions {
                        capture: PermissionState::Unsupported,
                        input: PermissionState::Unsupported,
                    },
                    clipboard: false,
                };
            }
        };
        let mut status = backend.status();
        let (displays, reason) = if status.available {
            let displays = backend.displays();
            // Listing displays can change the answer: the portal restores
            // its session to list them.
            status = backend.status();
            match displays {
                Ok(displays) if status.available => (displays, status.reason),
                Ok(_) => (Vec::new(), status.reason),
                Err(error) => (Vec::new(), status.reason.or(Some(error.to_string()))),
            }
        } else {
            (Vec::new(), status.reason)
        };
        StatusBody {
            platform: std::env::consts::OS,
            backend: Some(backend.name()),
            available: status.available,
            reason,
            displays,
            permissions: Permissions {
                capture: status.capture,
                input: status.input,
            },
            clipboard: status.clipboard,
        }
    }

    pub(crate) fn request_permission(
        &self,
        kind: PermissionKind,
    ) -> Result<StatusBody, ScreenError> {
        self.backend()?.request_permission(kind)?;
        Ok(self.status())
    }

    /// The display `requested` names, or the primary one. Blocks.
    pub(crate) fn resolve_display(
        &self,
        backend: &Arc<dyn Backend>,
        requested: Option<&str>,
    ) -> Result<DisplayInfo, ScreenError> {
        let displays = backend.displays()?;
        match requested {
            Some(id) => displays
                .into_iter()
                .find(|display| display.id == id)
                .ok_or_else(|| ScreenError::DisplayNotFound(id.into())),
            None => displays
                .iter()
                .find(|display| display.primary)
                .or(displays.first())
                .cloned()
                .ok_or_else(|| ScreenError::Unavailable("This desktop reports no displays".into())),
        }
    }

    /// Runs expanded input on `display`, holding the input lock so another
    /// caller's events never land in the middle. `held` learns what stays
    /// pressed. Stops between steps once `cancel` is set. Blocks.
    pub(crate) fn run_input(
        &self,
        backend: &dyn Backend,
        display: &str,
        steps: &[Step],
        held: &mut Held,
        cancel: &AtomicBool,
    ) -> Result<(), ScreenError> {
        let _turn = lock(&self.inner.input);
        for step in steps {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            match step {
                Step::Inject(event) => {
                    backend.inject(display, event)?;
                    held.record(display, event);
                }
                Step::Wait(pause) => std::thread::sleep(*pause),
            }
        }
        Ok(())
    }

    /// Lets go of whatever a departing source still holds, on the display
    /// each went down on. Blocks.
    pub(crate) fn release(&self, backend: &dyn Backend, held: &mut Held) {
        let _turn = lock(&self.inner.input);
        for (display, event) in held.release() {
            if let Err(error) = backend.inject(&display, &event) {
                tracing::debug!(%error, "could not release a held key or button");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;
    use crate::backend::Capture;
    use crate::types::{BackendStatus, CaptureOptions};

    /// Like the portal: it learns its grant while listing displays, and has
    /// something to end when the core stops.
    #[derive(Default)]
    struct Stub {
        restored: AtomicBool,
        shutdowns: AtomicUsize,
    }

    fn with(config: ScreenConfig, backend: &Arc<Stub>) -> ScreenState {
        let state = ScreenState::new(config);
        *lock(&state.inner.selection) = Some(Selection::Ready {
            backend: backend.clone(),
            fake: None,
        });
        state
    }

    impl Backend for Stub {
        fn name(&self) -> &'static str {
            "stub"
        }

        fn status(&self) -> BackendStatus {
            if self.restored.load(Ordering::SeqCst) {
                return BackendStatus::ready(false);
            }
            BackendStatus {
                capture: PermissionState::Prompt,
                input: PermissionState::Prompt,
                reason: Some("not restored yet".into()),
                ..BackendStatus::ready(false)
            }
        }

        fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
            self.restored.store(true, Ordering::SeqCst);
            Ok(vec![DisplayInfo {
                id: "one".into(),
                name: "One".into(),
                x: 0,
                y: 0,
                width: 800,
                height: 600,
                scale: 1.0,
                primary: true,
            }])
        }

        fn open_capture(
            &self,
            _display: &str,
            _options: &CaptureOptions,
        ) -> Result<Box<dyn Capture>, ScreenError> {
            Err(ScreenError::Unsupported)
        }

        fn inject(
            &self,
            _display: &str,
            _event: &crate::input::InputEvent,
        ) -> Result<(), ScreenError> {
            Err(ScreenError::Unsupported)
        }

        fn shutdown(&self) {
            self.shutdowns.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn the_status_says_what_listing_the_displays_changed() {
        let state = with(ScreenConfig::default(), &Arc::default());
        let status = state.status();
        assert_eq!(status.displays.len(), 1);
        assert_eq!(status.permissions.capture, PermissionState::Granted);
        assert_eq!(status.reason, None);
    }

    #[test]
    fn stopping_shuts_the_backend_down_once_and_probes_nothing_after() {
        let backend = Arc::default();
        // A probe would open a fresh fake, never the desktop.
        let config = ScreenConfig {
            backend: Some("fake".into()),
            ..ScreenConfig::default()
        };
        let state = with(config, &backend);
        state.shutdown();
        state.shutdown();
        assert_eq!(backend.shutdowns.load(Ordering::SeqCst), 1);
        let status = state.status();
        assert!(!status.available);
        assert_eq!(status.reason.as_deref(), Some(STOPPING));
        assert!(state.fake().is_none());
    }

    #[test]
    fn a_probe_that_ends_after_the_core_began_stopping_is_shut_down_not_kept() {
        let state = ScreenState::new(ScreenConfig::default());
        state.shutdown();
        let late = Arc::new(Stub::default());
        let answer = state.publish(Selection::Ready {
            backend: late.clone(),
            fake: None,
        });
        assert!(matches!(answer, Err((None, reason)) if reason == STOPPING));
        assert_eq!(late.shutdowns.load(Ordering::SeqCst), 1);
        assert!(lock(&state.inner.selection).is_none());
    }

    #[test]
    fn stopping_does_not_wait_for_a_probe_under_way() {
        let backend = Arc::default();
        let state = with(ScreenConfig::default(), &backend);
        let probing = state.clone();
        let (held, wait) = std::sync::mpsc::channel();
        let probe = std::thread::spawn(move || {
            let _probing = lock(&probing.inner.probing);
            held.send(()).unwrap();
            std::thread::sleep(Duration::from_secs(3));
        });
        wait.recv().unwrap();
        let started = Instant::now();
        state.shutdown();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(backend.shutdowns.load(Ordering::SeqCst), 1);
        probe.join().unwrap();
    }
}
