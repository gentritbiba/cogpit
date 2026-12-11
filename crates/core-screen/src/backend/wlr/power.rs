//! Waking displays and putting them back. An idle daemon (hypridle,
//! swayidle) turns a display off once and turns it off again only after the
//! person has been active and idle once more, so a display Cogpit woke would
//! stay on for good. Cogpit switches it back off once no capture of it has
//! run for a while, when sharing goes off and when the core stops, unless
//! the person used the computer since the wake: then their daemon decides.
//! Without `ext-idle-notify` Cogpit cannot tell, and leaves it on.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use super::client::{Activity, Client, Switched};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::types::Frame;

/// How long waking a display waits for the compositor to confirm it.
const WAKE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long sharing going off waits to put displays back.
const RELEASE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a stopping core waits to put displays back.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(400);

pub(super) struct Power {
    client: Arc<Client>,
    /// A woken display goes back off once no capture of it ran for this long.
    put_back_after: Duration,
    state: Mutex<State>,
    changed: Condvar,
    /// Held while switching a display, so a put-back never lands after a
    /// wake that followed it.
    switching: Mutex<()>,
}

#[derive(Default)]
struct State {
    /// Open captures, by display.
    capturing: HashMap<String, usize>,
    /// Displays Cogpit woke and will put back.
    woken: HashMap<String, Woken>,
    watching: bool,
    stopped: bool,
}

struct Woken {
    /// The wake, or the end of the last capture of it since.
    since: Instant,
    activity: Activity,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Power {
    pub fn new(client: Arc<Client>, put_back_after: Duration) -> Arc<Self> {
        Arc::new(Self {
            client,
            put_back_after,
            state: Mutex::default(),
            changed: Condvar::new(),
            switching: Mutex::new(()),
        })
    }

    /// Switches `display` on, confirmed by the compositor, and remembers to
    /// put it back if it was off.
    pub fn wake(self: &Arc<Self>, display: &str) -> Result<(), ScreenError> {
        let (_, output) = self.client.output(display)?;
        let _switching = lock(&self.switching);
        let deadline = Instant::now() + WAKE_TIMEOUT;
        let switched = self
            .client
            .set_power(display, &output.proxy, true, deadline)?;
        let mut state = lock(&self.state);
        let mut start = false;
        match switched {
            Switched::Already => {
                if let Some(woken) = state.woken.get_mut(display) {
                    woken.since = Instant::now();
                }
            }
            Switched::Changed if !state.stopped => {
                if let Some(activity) = self.client.watch_activity() {
                    let since = Instant::now();
                    state
                        .woken
                        .insert(display.into(), Woken { since, activity });
                    start = !std::mem::replace(&mut state.watching, true);
                    self.changed.notify_all();
                }
            }
            Switched::Changed => {}
        }
        drop(state);
        if start {
            self.watch();
        }
        Ok(())
    }

    /// Counts `capture` as a capture of `display` while it lives.
    pub fn watched(self: &Arc<Self>, display: &str, capture: Box<dyn Capture>) -> Box<dyn Capture> {
        *lock(&self.state)
            .capturing
            .entry(display.into())
            .or_default() += 1;
        Box::new(Watched {
            capture,
            power: self.clone(),
            display: display.into(),
        })
    }

    /// Sharing went off: every display Cogpit woke goes back off now.
    pub fn release(&self) {
        let _switching = lock(&self.switching);
        self.put_back(None, Instant::now() + RELEASE_TIMEOUT);
    }

    /// The core is stopping: as [`Power::release`], within a short budget,
    /// and nothing is woken or put back after.
    pub fn shutdown(&self) {
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        lock(&self.state).stopped = true;
        self.changed.notify_all();
        let _switching = loop {
            match self.switching.try_lock() {
                Ok(guard) => break guard,
                Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(TryLockError::WouldBlock) => {
                    tracing::warn!("a display was still switching when the core stopped");
                    return;
                }
            }
        };
        self.put_back(None, deadline);
    }

    /// Switches off the woken displays named in `only` that are still due,
    /// or every woken display, unless the person was active since the wake.
    /// The caller holds `switching`.
    fn put_back(&self, only: Option<&[String]>, deadline: Instant) {
        let taken: Vec<(String, Woken)> = {
            let mut state = lock(&self.state);
            match only {
                None => state.woken.drain().collect(),
                Some(displays) => {
                    let due: Vec<&String> = displays
                        .iter()
                        .filter(|display| self.due(&state, display).is_none())
                        .collect();
                    due.into_iter()
                        .filter_map(|display| state.woken.remove_entry(display))
                        .collect()
                }
            }
        };
        for (id, woken) in taken {
            if woken.activity.seen() {
                tracing::debug!(display = %id, "left on: the person used the computer since the wake");
                continue;
            }
            let switched = self
                .client
                .output(&id)
                .and_then(|(_, output)| self.client.set_power(&id, &output.proxy, false, deadline));
            match switched {
                Ok(_) => tracing::info!(display = %id, "put a woken display back to sleep"),
                Err(error) => {
                    tracing::debug!(display = %id, %error, "could not put a display back");
                }
            }
        }
    }

    /// How long until `display` is due to go back off: `None` when it is
    /// due now or was not woken, `Some(MAX)` while a capture of it runs.
    fn due(&self, state: &State, display: &str) -> Option<Duration> {
        let woken = state.woken.get(display)?;
        if state.capturing.get(display).is_some_and(|count| *count > 0) {
            return Some(Duration::MAX);
        }
        let left = (woken.since + self.put_back_after).saturating_duration_since(Instant::now());
        (!left.is_zero()).then_some(left)
    }

    /// Puts woken displays back as they fall due, until none is left.
    fn watch(self: &Arc<Self>) {
        let power = self.clone();
        let spawned = std::thread::Builder::new()
            .name("screen-wayland-power".into())
            .spawn(move || power.run());
        if spawned.is_err() {
            tracing::warn!("could not start the thread that puts woken displays back");
            lock(&self.state).watching = false;
        }
    }

    fn run(&self) {
        let mut state = lock(&self.state);
        loop {
            if state.stopped || state.woken.is_empty() {
                state.watching = false;
                return;
            }
            let mut due = Vec::new();
            let mut wait = self.put_back_after;
            for display in state.woken.keys() {
                match self.due(&state, display) {
                    None => due.push(display.clone()),
                    Some(left) => wait = wait.min(left),
                }
            }
            if due.is_empty() {
                state = self
                    .changed
                    .wait_timeout(state, wait)
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .0;
                continue;
            }
            drop(state);
            {
                let _switching = lock(&self.switching);
                self.put_back(Some(&due), Instant::now() + WAKE_TIMEOUT);
            }
            state = lock(&self.state);
        }
    }

    fn capture_ended(&self, display: &str) {
        let mut state = lock(&self.state);
        if let Some(count) = state.capturing.get_mut(display) {
            *count -= 1;
            if *count == 0 {
                state.capturing.remove(display);
            }
        }
        if let Some(woken) = state.woken.get_mut(display) {
            woken.since = Instant::now();
        }
        self.changed.notify_all();
    }
}

/// A capture counted in [`State::capturing`] while it lives.
struct Watched {
    capture: Box<dyn Capture>,
    power: Arc<Power>,
    display: String,
}

impl Capture for Watched {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        self.capture.next_frame(timeout)
    }
}

impl Drop for Watched {
    fn drop(&mut self) {
        self.power.capture_ended(&self.display);
    }
}
