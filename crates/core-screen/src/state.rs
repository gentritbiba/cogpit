//! The crate's state for the core's lifetime: which backend serves this
//! machine, the running captures, and the lock that keeps one caller's input
//! from interleaving with another's.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};

use crate::backend::fake::FakeBackend;
use crate::backend::{self, Backend, BackendContext, Selected};
use crate::error::ScreenError;
use crate::input::{Held, Step};
use crate::pipeline::capture::Captures;
use crate::types::{DisplayInfo, PermissionKind, PermissionState};

/// Selection probes the desktop again at most this often while it is unavailable.
const REPROBE_AFTER: Duration = Duration::from_secs(1);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(1);
/// How long a stopping core gives input under way and the backend to let
/// go of held keys and buttons.
const LET_GO_LIMIT: Duration = Duration::from_millis(300);
const STOPPING: &str = "Cogpit is stopping";
/// How often a pause in input looks for a release.
const PAUSE_SLICE: Duration = Duration::from_millis(10);
/// HTTP input's source: keys it holds stay down between requests.
const HTTP: Source = Source(0);
const NOT_RUN: &str =
    "Screen sharing was turned off or to view only before the input ran; none of it was typed";
const ENDED: &str = "Screen sharing was turned off";
const UNFINISHED: &str = "Cogpit could not finish ending the last screen sharing session; turn screen sharing off and on again";
const CUT_SHORT: &str = "Screen sharing was turned off or to view only before all of the input ran; some of it may already have been typed";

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
    /// Taken for each run of input, so one caller's events never land in
    /// the middle of another's; it guards what every source holds down.
    input: Mutex<BTreeMap<Source, Held>>,
    sources: AtomicU64,
    /// Moves on whenever sharing drops ([`ScreenState::release`], or the
    /// core stopping): input admitted before stops between steps.
    released: watch::Sender<u64>,
    /// Moves on when sharing goes off or the core stops: every stream ends.
    ended: watch::Sender<u64>,
    /// Work that may open something on the desktop for a request, and the
    /// releases still ending what came before it.
    gate: Gate,
    /// The release worker's queue: one teardown at a time, in order.
    teardowns: std::sync::mpsc::Sender<(Teardown, oneshot::Sender<()>)>,
}

/// The generation a request was admitted under, for work that may open
/// something on the desktop for it.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Ticket {
    /// Input, which any release ends.
    Input(u64),
    /// Anything else, which sharing going off ends.
    Sharing(u64),
}

/// Where input comes from: HTTP, or one stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Source(u64);

fn next(generation: &mut u64) {
    *generation += 1;
}

#[derive(Default)]
struct Gate {
    state: Mutex<GateState>,
    changed: Condvar,
}

#[derive(Default)]
struct GateState {
    /// Requests' work under way that may open something on the desktop.
    working: usize,
    /// Releases that answered and are still ending what came before them.
    tearing_down: usize,
    /// A release failed to end what came before it: nothing opens until a
    /// release of everything finishes.
    unfinished: bool,
}

impl Gate {
    fn lock(&self) -> MutexGuard<'_, GateState> {
        lock(&self.state)
    }

    fn wait<'a>(&self, state: MutexGuard<'a, GateState>) -> MutexGuard<'a, GateState> {
        self.changed
            .wait(state)
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn change(&self, change: impl FnOnce(&mut GateState)) {
        change(&mut self.lock());
        self.changed.notify_all();
    }
}

/// Work under way through the gate, done when dropped.
pub(crate) struct Working<'a>(&'a Gate);

impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.0.change(|gate| gate.working -= 1);
    }
}

/// What a release still ends after it answered, on the release worker:
/// [`Teardown::run`] waits for the requests' work admitted before it, lets
/// go of held input, waits for a capture opening, then calls the backend's
/// `release` hook. Work admitted after the release waits for it, so nothing
/// new races the old session's close.
struct Teardown {
    state: ScreenState,
    scope: Release,
    finished: bool,
}

impl Teardown {
    /// Blocks for as long as the platform takes to close.
    fn run(mut self) {
        let inner = &self.state.inner;
        {
            let mut gate = inner.gate.lock();
            while gate.working > 0 {
                gate = inner.gate.wait(gate);
            }
        }
        let backend = self.state.selected();
        if let Some(backend) = &backend {
            self.state.let_go_all(backend.as_ref());
        }
        if self.scope == Release::All {
            inner.captures.settle_opening();
            if let Some(backend) = backend {
                backend.release();
            }
        }
        self.finished = true;
    }
}

impl Drop for Teardown {
    fn drop(&mut self) {
        let (finished, all) = (self.finished, self.scope == Release::All);
        self.state.inner.gate.change(|gate| {
            gate.tearing_down -= 1;
            if !finished {
                gate.unfinished = true;
            } else if all {
                gate.unfinished = false;
            }
        });
    }
}

/// How far a run of input got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ran {
    All,
    /// Stopped before any event reached the backend.
    Nothing,
    /// Stopped after some had.
    Partly,
}

/// What `POST /release` lets go of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Release {
    /// Control went to view: running and queued input.
    Input,
    /// Sharing went off: input, every stream and capture, and what the
    /// backend keeps open on the desktop.
    All,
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
        let (teardowns, queued) = std::sync::mpsc::channel::<(Teardown, oneshot::Sender<()>)>();
        // Started with the core: a release never depends on getting a
        // thread, or a blocking-pool thread, when it is asked for.
        std::thread::Builder::new()
            .name("screen-release".into())
            .spawn(move || {
                for (teardown, done) in queued {
                    let run = std::panic::AssertUnwindSafe(|| teardown.run());
                    if std::panic::catch_unwind(run).is_err() {
                        tracing::error!("a screen release failed to end what came before it");
                    }
                    let _ = done.send(());
                }
            })
            .expect("the core starts the screen release worker");
        Self {
            inner: Arc::new(Inner {
                config,
                selection: Mutex::new(None),
                probing: Mutex::new(()),
                stopped: AtomicBool::new(false),
                captures: Captures::default(),
                input: Mutex::default(),
                sources: AtomicU64::new(HTTP.0 + 1),
                released: watch::Sender::new(0),
                ended: watch::Sender::new(0),
                gate: Gate::default(),
                teardowns,
            }),
        }
    }

    /// Stops every capture, then lets the backend end what it keeps open on
    /// the desktop. Nothing probes after, and a probe under way never holds
    /// it up. Blocks for about a second for the captures, then for the
    /// backend's own bounded shutdown.
    pub fn shutdown(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        // Waits for no request: the backend's shutdown refuses what is
        // still under way.
        self.inner.released.send_modify(next);
        self.inner.ended.send_modify(next);
        if let Some(backend) = self.selected() {
            self.let_go_by(backend, Instant::now() + LET_GO_LIMIT);
        }
        self.inner.captures.close(SHUTDOWN_GRACE);
        let selection = lock(&self.inner.selection).take();
        if let Some(Selection::Ready { backend, .. }) = selection {
            backend.shutdown();
        }
    }

    /// `POST /release`: sharing dropped to view (`Input`) or off (`All`).
    /// At once, input under way stops at its next step and queued input
    /// is dropped, and with `All` every stream and capture ends. Letting go
    /// of held input and the backend's hook are queued for the release
    /// worker; the answer resolves when they are done. Never probes: with
    /// no backend selected there is nothing to end.
    pub(crate) fn release(&self, scope: Release) -> oneshot::Receiver<()> {
        // Under the gate, so work is either admitted before (and waited
        // for) or checks after and is refused.
        self.inner.gate.change(|gate| {
            self.inner.released.send_modify(next);
            if scope == Release::All {
                self.inner.ended.send_modify(next);
            }
            gate.tearing_down += 1;
        });
        if scope == Release::All {
            self.inner.captures.end_all(self.admit_sharing());
        }
        let teardown = Teardown {
            state: self.clone(),
            scope,
            finished: false,
        };
        let (done, finished) = oneshot::channel();
        if self.inner.teardowns.send((teardown, done)).is_err() {
            tracing::error!("the screen release worker is gone");
        }
        finished
    }

    /// Runs `open`, a request's work that may open something on the
    /// desktop (a platform session), unless sharing dropped after the
    /// request's `ticket`; after a release, it first waits for the release
    /// to end what came before. A release waits for it, then ends what it
    /// opened. Blocks.
    pub(crate) fn opening<T>(
        &self,
        ticket: Ticket,
        open: impl FnOnce() -> Result<T, ScreenError>,
    ) -> Result<T, ScreenError> {
        let _working = self
            .enter(ticket)
            .map_err(|reason| ScreenError::Unavailable(reason.into()))?;
        open()
    }

    /// Counts in work admitted under `ticket` until the guard drops: refused
    /// (with why) once sharing dropped after it or while a release could
    /// not finish, and after a release it first waits for the release to
    /// end what came before. Blocks.
    pub(crate) fn enter(&self, ticket: Ticket) -> Result<Working<'_>, &'static str> {
        let gate = &self.inner.gate;
        let mut state = gate.lock();
        loop {
            if let Some(reason) = self.refusal(ticket) {
                return Err(reason);
            }
            if state.tearing_down == 0 {
                if state.unfinished {
                    return Err(UNFINISHED);
                }
                state.working += 1;
                return Ok(Working(gate));
            }
            state = gate.wait(state);
        }
    }

    /// Why work admitted under `ticket` may not open anything now.
    fn refusal(&self, ticket: Ticket) -> Option<&'static str> {
        match ticket {
            Ticket::Input(admitted) => (self.admit_input() != admitted).then_some(NOT_RUN),
            Ticket::Sharing(admitted) => (self.admit_sharing() != admitted).then_some(ENDED),
        }
    }

    /// The input generation now: input admitted under it stops once a
    /// release moves it on.
    pub(crate) fn admit_input(&self) -> u64 {
        *self.inner.released.borrow()
    }

    /// Sharing's generation now: what is admitted under it ends when
    /// sharing goes off.
    pub(crate) fn admit_sharing(&self) -> u64 {
        *self.inner.ended.borrow()
    }

    /// A new stream's input source.
    pub(crate) fn input_source(&self) -> Source {
        Source(self.inner.sources.fetch_add(1, Ordering::Relaxed))
    }

    /// Hears sharing go off, for a stream to end.
    pub(crate) fn ends(&self) -> watch::Receiver<u64> {
        self.inner.ended.subscribe()
    }

    /// The backend selected now, without probing.
    fn selected(&self) -> Option<Arc<dyn Backend>> {
        match lock(&self.inner.selection).as_ref() {
            Some(Selection::Ready { backend, .. }) => Some(backend.clone()),
            _ => None,
        }
    }

    /// Whether the config chose the fake backend.
    pub(crate) fn runs_fake(&self) -> bool {
        self.inner.config.backend.as_deref() == Some("fake")
    }

    /// The fake backend, when the config chose it. Never probes the desktop.
    pub fn fake(&self) -> Option<Arc<FakeBackend>> {
        if !self.runs_fake() {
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

    /// What `GET /status` answers. Only `live` lists the displays the way
    /// requests find them, which may start the portal's session; otherwise
    /// it starts nothing. Blocks.
    /// Lists the displays as requests find them when `live` (which may
    /// open a platform session), for a request admitted under that ticket;
    /// otherwise, or once sharing dropped after it, only what is known.
    pub(crate) fn status(&self, live: Option<Ticket>) -> StatusBody {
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
            let displays = match live {
                Some(ticket) => match self.enter(ticket) {
                    Ok(_working) => backend.displays(),
                    Err(_) => backend.known_displays(),
                },
                None => backend.known_displays(),
            };
            // Listing them live can change the answer: the portal restores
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
        let unfinished = self.inner.gate.lock().unfinished;
        StatusBody {
            platform: std::env::consts::OS,
            backend: Some(backend.name()),
            available: status.available && !unfinished,
            reason: if unfinished {
                Some(UNFINISHED.into())
            } else {
                reason
            },
            displays,
            permissions: Permissions {
                capture: status.capture,
                input: status.input,
            },
            clipboard: status.clipboard,
        }
    }

    /// Asks the OS for `kind` for a request admitted under sharing
    /// generation `sharing`, then answers the status it left. Blocks.
    pub(crate) fn request_permission(
        &self,
        kind: PermissionKind,
        sharing: u64,
    ) -> Result<StatusBody, ScreenError> {
        let backend = self.backend()?;
        let ticket = Ticket::Sharing(sharing);
        self.opening(ticket, || backend.request_permission(kind))?;
        Ok(self.status(Some(ticket)))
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

    pub(crate) fn skydive(
        &self,
        action: &backend::SkydiveAction,
        admitted: u64,
    ) -> Result<backend::SkydiveStatus, ScreenError> {
        let backend = self.backend()?;
        self.opening(Ticket::Input(admitted), || {
            let _input = self
                .inner
                .input
                .try_lock()
                .map_err(|_| ScreenError::Other("Screen input is busy".into()))?;
            backend.skydive(action, &|| self.admit_input() == admitted)
        })
    }

    /// One `POST /input` request's steps, admitted under `admitted`. Keys
    /// it leaves down stay down for the next request, until a release. Cut
    /// short by a release, which also lets go of what it pressed, it says
    /// part of it may have run. Blocks.
    pub(crate) fn run_request(
        &self,
        backend: &dyn Backend,
        display: &str,
        steps: &[Step],
        admitted: u64,
    ) -> Result<(), ScreenError> {
        match self.run_input(backend, display, steps, HTTP, admitted, None)? {
            Ran::All => Ok(()),
            Ran::Nothing => Err(ScreenError::Unavailable(NOT_RUN.into())),
            Ran::Partly => Err(ScreenError::Unavailable(CUT_SHORT.into())),
        }
    }

    /// Runs expanded input admitted under `admitted` on `display`, holding
    /// the input lock so another caller's events never land in the middle,
    /// and noting what `source` leaves pressed. Stops between steps once a
    /// release follows its admission or `cancel` is set; an event that
    /// fails meanwhile counts as stopped. Blocks.
    pub(crate) fn run_input(
        &self,
        backend: &dyn Backend,
        display: &str,
        steps: &[Step],
        source: Source,
        admitted: u64,
        cancel: Option<&AtomicBool>,
    ) -> Result<Ran, ScreenError> {
        let stopped = || {
            cancel.is_some_and(|cancel| cancel.load(Ordering::SeqCst))
                || self.admit_input() != admitted
        };
        let mut holds = lock(&self.inner.input);
        let mut sent = false;
        let cut = |sent: bool| Ok(if sent { Ran::Partly } else { Ran::Nothing });
        for step in steps {
            if stopped() {
                return cut(sent);
            }
            match step {
                Step::Inject(event) => {
                    sent = true;
                    match backend.inject(display, event) {
                        Ok(()) => holds.entry(source).or_default().record(display, event),
                        Err(_) if stopped() => return cut(sent),
                        Err(error) => return Err(error),
                    }
                }
                Step::Wait(pause) => {
                    let until = Instant::now() + *pause;
                    while !stopped() {
                        let left = until.saturating_duration_since(Instant::now());
                        if left.is_zero() {
                            break;
                        }
                        std::thread::sleep(left.min(PAUSE_SLICE));
                    }
                }
            }
        }
        Ok(Ran::All)
    }

    /// Lets go of whatever a stream still holds, on the display each went
    /// down on, when it closes. Blocks.
    pub(crate) fn let_go(&self, backend: &dyn Backend, source: Source) {
        let mut holds = lock(&self.inner.input);
        if let Some(held) = holds.get_mut(&source) {
            Self::up(backend, held);
            holds.remove(&source);
        }
    }

    /// Lets go of everything any source holds. Blocks for the input under
    /// way to reach its next step.
    fn let_go_all(&self, backend: &dyn Backend) {
        Self::up_all(backend, lock(&self.inner.input));
    }

    /// The core is stopping: lets go of everything any source holds, but
    /// gives up at `deadline`, waiting neither for input under way nor for
    /// a stalled backend, so the shutdown hook still runs in time.
    fn let_go_by(&self, backend: Arc<dyn Backend>, deadline: Instant) {
        let holds = loop {
            match self.inner.input.try_lock() {
                Ok(mut holds) => break std::mem::take(&mut *holds),
                Err(TryLockError::Poisoned(poisoned)) => {
                    break std::mem::take(&mut *poisoned.into_inner());
                }
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(PAUSE_SLICE);
                }
                Err(TryLockError::WouldBlock) => {
                    tracing::warn!("input under way kept its keys down past the stop");
                    return;
                }
            }
        };
        if holds.is_empty() {
            return;
        }
        let (done, finished) = std::sync::mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("screen-let-go".into())
            .spawn(move || {
                for mut held in holds.into_values() {
                    Self::up(backend.as_ref(), &mut held);
                }
                let _ = done.send(());
            });
        if spawned.is_ok()
            && finished
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .is_err()
        {
            tracing::warn!("the desktop took too long to let go of held keys");
        }
    }

    fn up_all(backend: &dyn Backend, mut holds: MutexGuard<'_, BTreeMap<Source, Held>>) {
        for held in holds.values_mut() {
            Self::up(backend, held);
        }
        holds.clear();
    }

    /// Each key or button stays held until its up event was sent, so a
    /// let-go cut off midway leaves the rest for the next.
    fn up(backend: &dyn Backend, held: &mut Held) {
        while let Some((display, up)) = held.next_up() {
            if let Err(error) = backend.inject(&display, &up) {
                tracing::debug!(%error, "could not release a held key or button");
            }
            held.record(&display, &up);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;
    use crate::backend::Capture;
    use crate::types::{BackendStatus, CaptureOptions};

    /// Like the portal: it restores its session to list displays, knows
    /// none before, and has something to end when sharing goes off or the
    /// core stops.
    #[derive(Default)]
    struct Stub {
        restored: AtomicBool,
        shutdowns: AtomicUsize,
        releases: AtomicUsize,
        /// When set, `release` waits for it, as a slow platform close.
        slow_release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        /// When set, the next `release` panics.
        broken_release: AtomicBool,
    }

    fn with<B: Backend + 'static>(config: ScreenConfig, backend: &Arc<B>) -> ScreenState {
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

        fn known_displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
            if self.restored.load(Ordering::SeqCst) {
                return self.displays();
            }
            Ok(Vec::new())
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

        fn release(&self) {
            if let Some(closed) = lock(&self.slow_release).take() {
                closed.recv().unwrap();
            }
            assert!(
                !self.broken_release.swap(false, Ordering::SeqCst),
                "the close broke"
            );
            self.releases.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn a_status_starts_nothing_and_a_live_one_says_what_listing_changed() {
        let backend: Arc<Stub> = Arc::default();
        let state = with(ScreenConfig::default(), &backend);
        let status = state.status(None);
        assert!(status.displays.is_empty());
        assert!(!backend.restored.load(Ordering::SeqCst));
        let status = state.status(Some(Ticket::Sharing(state.admit_sharing())));
        assert_eq!(status.displays.len(), 1);
        assert_eq!(status.permissions.capture, PermissionState::Granted);
        assert_eq!(status.reason, None);
    }

    #[test]
    fn stopping_shuts_the_backend_down_once_and_probes_nothing_after() {
        let backend: Arc<Stub> = Arc::default();
        // A probe would open a fresh fake, never the desktop.
        let config = ScreenConfig {
            backend: Some("fake".into()),
            ..ScreenConfig::default()
        };
        let state = with(config, &backend);
        state.shutdown();
        state.shutdown();
        assert_eq!(backend.shutdowns.load(Ordering::SeqCst), 1);
        let status = state.status(None);
        assert!(!status.available);
        assert_eq!(status.reason.as_deref(), Some(STOPPING));
        assert!(state.fake().is_none());
    }

    /// Records what it is sent, holding the first event until let through.
    #[derive(Default)]
    struct Typist {
        typed: Mutex<Vec<String>>,
        first: Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
        /// Set: the event let through fails, as one cut off by a close.
        fail: AtomicBool,
        /// Set: the next event panics before it is sent.
        broken: AtomicBool,
    }

    impl Backend for Typist {
        fn name(&self) -> &'static str {
            "typist"
        }

        fn status(&self) -> BackendStatus {
            BackendStatus::ready(false)
        }

        fn displays(&self) -> Result<Vec<DisplayInfo>, ScreenError> {
            Ok(Vec::new())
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
            event: &crate::input::InputEvent,
        ) -> Result<(), ScreenError> {
            assert!(
                !self.broken.swap(false, Ordering::SeqCst),
                "the event broke"
            );
            lock(&self.typed).push(match event {
                crate::input::InputEvent::Text { text } => text.clone(),
                other => format!("{other:?}"),
            });
            if let Some((entered, go)) = lock(&self.first).take() {
                entered.send(()).unwrap();
                go.recv().unwrap();
            }
            if self.fail.load(Ordering::SeqCst) {
                return Err(ScreenError::Unavailable("the session closed".into()));
            }
            Ok(())
        }
    }

    /// Runs `steps` as one HTTP request while a release lands during its
    /// first event: what the request answered, and what reached `typist`.
    fn released_during(
        state: &ScreenState,
        typist: &Arc<Typist>,
        steps: &[Step],
    ) -> (Result<(), ScreenError>, Vec<String>) {
        lock(&typist.typed).clear();
        let (entered, typing) = std::sync::mpsc::channel();
        let (go, wait) = std::sync::mpsc::channel();
        *lock(&typist.first) = Some((entered, wait));
        let admitted = state.admit_input();
        let runner = {
            let (state, typist, steps) = (state.clone(), typist.clone(), steps.to_vec());
            std::thread::spawn(move || state.run_request(typist.as_ref(), "d", &steps, admitted))
        };
        typing.recv().unwrap();
        // The release waits for the event under way before letting go.
        let release = {
            let state = state.clone();
            std::thread::spawn(move || state.release(Release::Input).blocking_recv().unwrap())
        };
        while state.admit_input() == admitted {
            std::thread::yield_now();
        }
        go.send(()).unwrap();
        let answer = runner.join().unwrap();
        release.join().unwrap();
        (answer, lock(&typist.typed).clone())
    }

    #[test]
    fn a_release_stops_input_between_steps_lets_go_of_every_held_key_and_says_so() {
        use crate::input::{Action, InputEvent};
        use crate::keys::Key;
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let shift = |action| {
            Step::Inject(InputEvent::Key {
                code: Key::ShiftLeft,
                action,
            })
        };
        let named = |step: &Step| match step {
            Step::Inject(event) => format!("{event:?}"),
            Step::Wait(_) => unreachable!(),
        };
        let (down, up) = (shift(Action::Down), shift(Action::Up));
        let text = Step::Inject(InputEvent::Text {
            text: "typed".into(),
        });

        // Cut short after its first event: the rest never runs, the key it
        // pressed goes up, and it says part of it may have run.
        let (answer, typed) =
            released_during(&state, &typist, &[down.clone(), text.clone(), up.clone()]);
        assert!(matches!(answer, Err(ScreenError::Unavailable(ref reason)) if reason == CUT_SHORT));
        assert_eq!(typed, [named(&down), named(&up)]);

        // Released during its last event: it all ran, and the key it left
        // down still goes up.
        let (answer, typed) = released_during(&state, &typist, std::slice::from_ref(&down));
        answer.unwrap();
        assert_eq!(typed, [named(&down), named(&up)]);

        // A key one request leaves down stays down for the next, until a
        // release; input admitted after a release runs whole.
        lock(&typist.typed).clear();
        let admitted = state.admit_input();
        state
            .run_request(
                typist.as_ref(),
                "d",
                &[down.clone(), text.clone()],
                admitted,
            )
            .unwrap();
        state.release(Release::Input).blocking_recv().unwrap();
        assert_eq!(
            *lock(&typist.typed),
            [named(&down), "typed".into(), named(&up)]
        );

        // Released before it reached the backend: it says none of it ran.
        lock(&typist.typed).clear();
        let admitted = state.admit_input();
        state.release(Release::Input).blocking_recv().unwrap();
        assert!(matches!(
            state.run_request(typist.as_ref(), "d", std::slice::from_ref(&down), admitted),
            Err(ScreenError::Unavailable(reason)) if reason == NOT_RUN
        ));
        assert!(lock(&typist.typed).is_empty());

        // An event that fails as the release cuts it off may have landed.
        typist.fail.store(true, Ordering::SeqCst);
        let (answer, _) = released_during(&state, &typist, &[text, up]);
        assert!(matches!(answer, Err(ScreenError::Unavailable(ref reason)) if reason == CUT_SHORT));
    }

    #[test]
    fn a_let_go_cut_off_midway_leaves_the_rest_for_the_next_release() {
        use crate::input::{Action, InputEvent};
        use crate::keys::Key;
        // No `release` hook of its own, like X11, macOS and Windows.
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let key = |code, action| InputEvent::Key { code, action };
        let downs =
            [Key::ShiftLeft, Key::ControlLeft].map(|code| Step::Inject(key(code, Action::Down)));
        state
            .run_request(typist.as_ref(), "d", &downs, state.admit_input())
            .unwrap();
        lock(&typist.typed).clear();
        typist.broken.store(true, Ordering::SeqCst);
        state.release(Release::All).blocking_recv().unwrap();
        assert!(lock(&typist.typed).is_empty());
        let open = state.opening(Ticket::Sharing(state.admit_sharing()), || Ok(()));
        assert!(matches!(open, Err(ScreenError::Unavailable(reason)) if reason == UNFINISHED));
        // Both keys are still held: the next release lets go of them.
        state.release(Release::All).blocking_recv().unwrap();
        let ups =
            [Key::ShiftLeft, Key::ControlLeft].map(|code| format!("{:?}", key(code, Action::Up)));
        assert_eq!(*lock(&typist.typed), ups);
        state
            .opening(Ticket::Sharing(state.admit_sharing()), || Ok(()))
            .unwrap();
    }

    #[test]
    fn shutdown_gives_a_stalled_backend_only_so_long_to_let_go() {
        use crate::input::{Action, InputEvent};
        use crate::keys::Key;
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let admitted = state.admit_input();
        let down = InputEvent::Key {
            code: Key::ShiftLeft,
            action: Action::Down,
        };
        state
            .run_request(typist.as_ref(), "d", &[Step::Inject(down)], admitted)
            .unwrap();
        // The key-up stalls in the backend.
        let (entered, letting_go) = std::sync::mpsc::channel();
        let (go, wait) = std::sync::mpsc::channel();
        *lock(&typist.first) = Some((entered, wait));
        let started = Instant::now();
        state.shutdown();
        assert!(started.elapsed() < LET_GO_LIMIT + Duration::from_millis(500));
        letting_go.recv().unwrap();
        go.send(()).unwrap();
    }

    #[test]
    fn a_pause_in_input_ends_at_a_release() {
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let steps = [Step::Wait(Duration::from_secs(5))];
        let admitted = state.admit_input();
        let runner = {
            let (state, typist) = (state.clone(), typist.clone());
            std::thread::spawn(move || state.run_request(typist.as_ref(), "d", &steps, admitted))
        };
        std::thread::sleep(Duration::from_millis(50));
        let started = Instant::now();
        state.release(Release::Input).blocking_recv().unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        runner.join().unwrap().unwrap();
    }

    #[test]
    fn shutdown_lets_go_of_what_http_input_holds() {
        use crate::input::{Action, InputEvent};
        use crate::keys::Key;
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let shift = |action| InputEvent::Key {
            code: Key::ShiftLeft,
            action,
        };
        let admitted = state.admit_input();
        state
            .run_request(
                typist.as_ref(),
                "d",
                &[Step::Inject(shift(Action::Down))],
                admitted,
            )
            .unwrap();
        state.shutdown();
        assert_eq!(
            *lock(&typist.typed),
            [
                format!("{:?}", shift(Action::Down)),
                format!("{:?}", shift(Action::Up))
            ]
        );
    }

    #[test]
    fn a_release_refuses_work_admitted_before_waits_for_it_and_holds_work_admitted_after() {
        let backend: Arc<Stub> = Arc::default();
        let state = with(ScreenConfig::default(), &backend);
        let (input, sharing) = (
            Ticket::Input(state.admit_input()),
            Ticket::Sharing(state.admit_sharing()),
        );
        state.release(Release::Input).blocking_recv().unwrap();
        assert!(matches!(
            state.opening(input, || Ok(())),
            Err(ScreenError::Unavailable(reason)) if reason == NOT_RUN
        ));
        state.opening(sharing, || Ok(())).unwrap();
        let Ticket::Sharing(admitted) = sharing else {
            unreachable!()
        };
        state
            .request_permission(PermissionKind::Capture, admitted)
            .unwrap();

        // Under way when sharing goes off.
        let (entered, opening) = std::sync::mpsc::channel();
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let worker = {
            let state = state.clone();
            std::thread::spawn(move || {
                state.opening(sharing, || {
                    entered.send(()).unwrap();
                    wait.recv().unwrap();
                    Ok(())
                })
            })
        };
        opening.recv().unwrap();
        let (closed, closing) = std::sync::mpsc::channel();
        *lock(&backend.slow_release) = Some(closing);
        // Answers at once: what was admitted before is refused from now.
        let torn_down = state.release(Release::All);
        assert!(matches!(
            state.opening(sharing, || Ok(())),
            Err(ScreenError::Unavailable(reason)) if reason == ENDED
        ));
        // Work admitted after waits until the old session's close is done.
        let after = Ticket::Sharing(state.admit_sharing());
        let (done, later) = std::sync::mpsc::channel();
        let admitted_after = {
            let state = state.clone();
            std::thread::spawn(move || {
                state.opening(after, || Ok(())).unwrap();
                done.send(()).unwrap();
            })
        };
        std::thread::sleep(Duration::from_millis(100));
        // The teardown waits for the work under way.
        assert_eq!(backend.releases.load(Ordering::SeqCst), 0);
        go.send(()).unwrap();
        worker.join().unwrap().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(later.try_recv().is_err());
        closed.send(()).unwrap();
        torn_down.blocking_recv().unwrap();
        assert_eq!(backend.releases.load(Ordering::SeqCst), 1);
        later.recv_timeout(Duration::from_secs(5)).unwrap();
        admitted_after.join().unwrap();
        // Nor does a person's request admitted before ask after.
        assert!(matches!(
            state.request_permission(PermissionKind::Capture, admitted),
            Err(ScreenError::Unavailable(reason)) if reason == ENDED
        ));
    }

    #[test]
    fn a_release_that_cannot_finish_holds_everything_until_sharing_goes_off_again() {
        let backend: Arc<Stub> = Arc::default();
        let state = with(ScreenConfig::default(), &backend);
        let open =
            |state: &ScreenState| state.opening(Ticket::Sharing(state.admit_sharing()), || Ok(()));
        backend.broken_release.store(true, Ordering::SeqCst);
        state.release(Release::All).blocking_recv().unwrap();
        assert_eq!(backend.releases.load(Ordering::SeqCst), 0);
        assert!(matches!(
            open(&state),
            Err(ScreenError::Unavailable(reason)) if reason == UNFINISHED
        ));
        let status = state.status(None);
        assert!(!status.available);
        assert_eq!(status.reason.as_deref(), Some(UNFINISHED));
        // Control to view ends no session.
        state.release(Release::Input).blocking_recv().unwrap();
        assert!(open(&state).is_err());
        // The worker lives on: sharing going off again ends the session.
        state.release(Release::All).blocking_recv().unwrap();
        assert_eq!(backend.releases.load(Ordering::SeqCst), 1);
        open(&state).unwrap();
        assert_ne!(state.status(None).reason.as_deref(), Some(UNFINISHED));
    }

    #[test]
    fn shutdown_lets_go_only_as_long_as_input_under_way_allows() {
        let typist = Arc::new(Typist::default());
        let state = with(ScreenConfig::default(), &typist);
        let (entered, typing) = std::sync::mpsc::channel();
        let (go, wait) = std::sync::mpsc::channel();
        *lock(&typist.first) = Some((entered, wait));
        let admitted = state.admit_input();
        let runner = {
            let (state, typist) = (state.clone(), typist.clone());
            let steps = [Step::Inject(crate::input::InputEvent::Text {
                text: "stuck".into(),
            })];
            std::thread::spawn(move || state.run_request(typist.as_ref(), "d", &steps, admitted))
        };
        typing.recv().unwrap();
        let started = Instant::now();
        state.shutdown();
        assert!(started.elapsed() < LET_GO_LIMIT + Duration::from_millis(500));
        go.send(()).unwrap();
        runner.join().unwrap().unwrap();
    }

    #[test]
    fn releasing_everything_ends_streams_and_the_backends_session_and_probes_nothing() {
        // Nothing selected: nothing to end, and no probe for one.
        let state = ScreenState::new(ScreenConfig {
            backend: Some("fake".into()),
            ..ScreenConfig::default()
        });
        state.release(Release::All).blocking_recv().unwrap();
        assert!(lock(&state.inner.selection).is_none());

        let backend: Arc<Stub> = Arc::default();
        let state = with(ScreenConfig::default(), &backend);
        let ends = state.ends();
        let admitted = state.admit_input();
        state.release(Release::Input).blocking_recv().unwrap();
        assert_ne!(state.admit_input(), admitted);
        assert!(!ends.has_changed().unwrap());
        assert_eq!(backend.releases.load(Ordering::SeqCst), 0);
        let admitted = state.admit_input();
        state.release(Release::All).blocking_recv().unwrap();
        assert_ne!(state.admit_input(), admitted);
        assert!(ends.has_changed().unwrap());
        assert_eq!(backend.releases.load(Ordering::SeqCst), 1);
        // The backend stays selected: the next request opens again.
        assert!(state.selected().is_some());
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
        let backend: Arc<Stub> = Arc::default();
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
