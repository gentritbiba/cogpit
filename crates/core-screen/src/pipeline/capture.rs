//! One capture thread per display, shared by everyone watching it: streams
//! and screenshots subscribe, and the thread stops when the last of them
//! leaves. Subscribers see only the latest frame; each encodes it at its own
//! size and pace.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

use tokio::sync::watch;

use crate::backend::{Backend, Capture};
use crate::error::ScreenError;
use crate::types::{CaptureOptions, Frame};

/// How long one `next_frame` call may wait, which bounds how late a capture
/// notices it lost its last viewer.
const POLL: Duration = Duration::from_millis(250);
const RETRY_FIRST: Duration = Duration::from_millis(500);
const RETRY_MAX: Duration = Duration::from_secs(5);
const OPTIONS: CaptureOptions = CaptureOptions { cursor: true };

/// What a display's capture holds right now.
#[derive(Debug, Clone, Default)]
pub(crate) struct Snapshot {
    /// Bumped on every frame and every error.
    pub seq: u64,
    pub frame: Option<Arc<Frame>>,
    /// Set while capturing fails; cleared by the next frame.
    pub error: Option<ScreenError>,
    /// The capture ended for good (shutdown, or it crashed).
    pub closed: bool,
}

struct Shared {
    display: String,
    snapshot: watch::Sender<Snapshot>,
    fps: AtomicU32,
    stop: AtomicBool,
    thread: OnceLock<Thread>,
}

impl Shared {
    fn wake(&self) {
        if let Some(thread) = self.thread.get() {
            thread.unpark();
        }
    }

    fn publish(&self, update: impl FnOnce(&mut Snapshot)) {
        self.snapshot.send_modify(|snapshot| {
            snapshot.seq += 1;
            update(snapshot);
        });
    }
}

#[derive(Default)]
struct Registry {
    live: Mutex<HashMap<String, Arc<Shared>>>,
    threads: Mutex<Vec<JoinHandle<()>>>,
    closed: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Registry {
    /// Drops `shared` from the live set if nobody subscribed since its last
    /// viewer left. Subscribing takes the same lock, so none can slip in.
    fn retire(&self, shared: &Arc<Shared>) -> bool {
        let mut live = lock(&self.live);
        if shared.snapshot.receiver_count() > 0 && !shared.stop.load(Ordering::SeqCst) {
            return false;
        }
        if live
            .get(&shared.display)
            .is_some_and(|current| Arc::ptr_eq(current, shared))
        {
            live.remove(&shared.display);
        }
        shared.stop.store(true, Ordering::SeqCst);
        true
    }
}

/// Takes a capture thread's display out of the live set however it ends,
/// panics included, and tells its subscribers.
struct Retirement {
    registry: Arc<Registry>,
    shared: Arc<Shared>,
}

impl Drop for Retirement {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        self.registry.retire(&self.shared);
        self.shared.publish(|snapshot| {
            snapshot.closed = true;
            snapshot.error.get_or_insert_with(|| {
                ScreenError::Unavailable("The screen capture stopped".into())
            });
        });
    }
}

#[derive(Clone, Default)]
pub(crate) struct Captures {
    registry: Arc<Registry>,
}

pub(crate) struct Subscription {
    pub snapshot: watch::Receiver<Snapshot>,
    /// The snapshot's `seq` when this subscription began: an error at or
    /// before it was published for someone else and is being retried.
    pub since: u64,
    shared: Arc<Shared>,
}

impl Subscription {
    pub fn display(&self) -> &str {
        &self.shared.display
    }

    /// The capture runs at the highest rate any of its viewers asked for.
    pub fn raise_fps(&self, fps: u32) {
        self.shared.fps.fetch_max(fps.max(1), Ordering::SeqCst);
    }

    /// The first frame captured for this subscriber, or the error that
    /// stopped it.
    pub async fn first_frame(&mut self, timeout: Duration) -> Result<Arc<Frame>, ScreenError> {
        let since = self.since;
        let receiver = &mut self.snapshot;
        let wait = async {
            loop {
                {
                    let snapshot = receiver.borrow_and_update();
                    match (&snapshot.frame, &snapshot.error) {
                        (Some(frame), None) => return Ok(frame.clone()),
                        (_, Some(error)) if snapshot.seq > since || snapshot.closed => {
                            return Err(error.clone());
                        }
                        _ => {}
                    }
                }
                if receiver.changed().await.is_err() {
                    return Err(ScreenError::Unavailable(
                        "The screen capture stopped".into(),
                    ));
                }
            }
        };
        tokio::time::timeout(timeout, wait)
            .await
            .unwrap_or_else(|_| {
                Err(ScreenError::Other(format!(
                    "The screen sent no picture within {} seconds",
                    timeout.as_secs()
                )))
            })
    }
}

impl Captures {
    /// Subscribes to `display`'s capture, starting it if nobody watches it yet.
    pub fn subscribe(
        &self,
        backend: &Arc<dyn Backend>,
        display: &str,
        fps: u32,
    ) -> Result<Subscription, ScreenError> {
        let mut live = lock(&self.registry.live);
        // Checked under the lock `close` sweeps with, so a capture started
        // here is either swept or never started.
        if self.registry.closed.load(Ordering::SeqCst) {
            return Err(ScreenError::Unavailable("Cogpit is shutting down".into()));
        }
        let shared = match live.get(display) {
            Some(shared) => shared.clone(),
            None => {
                let shared = self.start(backend.clone(), display)?;
                live.insert(display.into(), shared.clone());
                shared
            }
        };
        let snapshot = shared.snapshot.subscribe();
        let since = snapshot.borrow().seq;
        if snapshot.borrow().error.is_some() {
            shared.wake();
        }
        let subscription = Subscription {
            snapshot,
            since,
            shared,
        };
        subscription.raise_fps(fps);
        Ok(subscription)
    }

    fn start(&self, backend: Arc<dyn Backend>, display: &str) -> Result<Arc<Shared>, ScreenError> {
        let shared = Arc::new(Shared {
            display: display.into(),
            snapshot: watch::Sender::new(Snapshot::default()),
            fps: AtomicU32::new(1),
            stop: AtomicBool::new(false),
            thread: OnceLock::new(),
        });
        let (registry, thread_shared) = (self.registry.clone(), shared.clone());
        // The thread builds its own Retirement: one dropped with a closure
        // that never ran would retire under the lock `subscribe` holds.
        let handle = std::thread::Builder::new()
            .name(format!("screen-capture {display}"))
            .spawn(move || {
                run(
                    backend.as_ref(),
                    Retirement {
                        registry,
                        shared: thread_shared,
                    },
                );
            })
            .map_err(|error| {
                ScreenError::Other(format!("could not start a capture thread: {error}"))
            })?;
        let _ = shared.thread.set(handle.thread().clone());
        let mut threads = lock(&self.registry.threads);
        threads.retain(|thread| !thread.is_finished());
        threads.push(handle);
        Ok(shared)
    }

    /// Stops every capture and waits up to `grace` for their threads.
    pub fn close(&self, grace: Duration) {
        self.registry.closed.store(true, Ordering::SeqCst);
        self.stop_all();
        let deadline = Instant::now() + grace;
        let threads = std::mem::take(&mut *lock(&self.registry.threads));
        while threads.iter().any(|thread| !thread.is_finished()) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Ends every capture; their subscribers see `closed`. Used when the
    /// backend is replaced.
    pub fn stop_all(&self) {
        let live = std::mem::take(&mut *lock(&self.registry.live));
        for shared in live.values() {
            shared.stop.store(true, Ordering::SeqCst);
            shared.wake();
        }
    }
}

fn run(backend: &dyn Backend, retirement: Retirement) {
    let shared = &retirement.shared;
    let mut capture: Option<Box<dyn Capture>> = None;
    let mut retry = RETRY_FIRST;
    let mut last_frame: Option<Instant> = None;
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return;
        }
        if shared.snapshot.receiver_count() == 0 {
            capture = None;
            if retirement.registry.retire(shared) {
                return;
            }
            continue;
        }
        let failure = match capture.as_mut() {
            None => match backend.open_capture(&shared.display, &OPTIONS) {
                Ok(opened) => {
                    capture = Some(opened);
                    None
                }
                Err(error) => Some(error),
            },
            Some(active) => {
                if let Some(at) = last_frame {
                    let interval =
                        Duration::from_secs(1) / shared.fps.load(Ordering::SeqCst).max(1);
                    std::thread::sleep((at + interval).saturating_duration_since(Instant::now()));
                }
                match active.next_frame(POLL).and_then(|frame| match frame {
                    Some(frame) => frame.validate().map(|()| Some(frame)),
                    None => Ok(None),
                }) {
                    Ok(Some(frame)) => {
                        last_frame = Some(Instant::now());
                        retry = RETRY_FIRST;
                        shared.publish(|snapshot| {
                            snapshot.frame = Some(Arc::new(frame));
                            snapshot.error = None;
                        });
                        None
                    }
                    Ok(None) => None,
                    Err(error) => Some(error),
                }
            }
        };
        if let Some(error) = failure {
            tracing::debug!(display = %shared.display, %error, "screen capture failed");
            capture = None;
            shared.publish(|snapshot| snapshot.error = Some(error));
            std::thread::park_timeout(retry);
            retry = (retry * 2).min(RETRY_MAX);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::fake::FakeBackend;
    use crate::input::InputEvent;

    const WAIT: Duration = Duration::from_secs(10);

    fn fake() -> (Arc<FakeBackend>, Arc<dyn Backend>) {
        let fake = Arc::new(FakeBackend::new());
        let backend: Arc<dyn Backend> = fake.clone();
        (fake, backend)
    }

    async fn until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + WAIT;
        while !condition() {
            assert!(Instant::now() < deadline, "timed out");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn viewers_of_one_display_share_one_capture_until_the_last_leaves() {
        let (fake, backend) = fake();
        let captures = Captures::default();
        let mut first = captures.subscribe(&backend, "fake-1", 30).unwrap();
        let mut second = captures.subscribe(&backend, "fake-1", 30).unwrap();
        first.first_frame(WAIT).await.unwrap();
        second.first_frame(WAIT).await.unwrap();
        assert_eq!(fake.active_captures(), 1);

        let mut other = captures.subscribe(&backend, "fake-2", 30).unwrap();
        assert_eq!(other.first_frame(WAIT).await.unwrap().width, 1920);
        until(|| fake.active_captures() == 2).await;

        drop(first);
        drop(other);
        until(|| fake.active_captures() == 1).await;
        drop(second);
        until(|| fake.active_captures() == 0).await;

        // A new viewer starts it again.
        let mut again = captures.subscribe(&backend, "fake-1", 30).unwrap();
        again.first_frame(WAIT).await.unwrap();
        assert_eq!(fake.active_captures(), 1);
        captures.close(WAIT);
        assert_eq!(fake.active_captures(), 0);
    }

    #[tokio::test]
    async fn new_frames_reach_subscribers() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 60).unwrap();
        let first = viewer.first_frame(WAIT).await.unwrap();
        let seq = viewer.snapshot.borrow().seq;
        backend
            .inject("fake-1", &InputEvent::Move { x: 0.5, y: 0.5 })
            .unwrap();
        tokio::time::timeout(
            WAIT,
            viewer.snapshot.wait_for(|snapshot| snapshot.seq > seq),
        )
        .await
        .unwrap()
        .unwrap();
        let next = viewer.snapshot.borrow().frame.clone().unwrap();
        assert!(!Arc::ptr_eq(&first, &next));
        captures.close(WAIT);
    }

    #[tokio::test]
    async fn an_unknown_display_reports_its_error() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "nope", 30).unwrap();
        assert_eq!(
            viewer.first_frame(WAIT).await.unwrap_err(),
            ScreenError::DisplayNotFound("nope".into())
        );
        captures.close(WAIT);
    }

    #[tokio::test]
    async fn closing_tells_subscribers_and_refuses_new_ones() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 30).unwrap();
        viewer.first_frame(WAIT).await.unwrap();
        captures.close(WAIT);
        tokio::time::timeout(WAIT, viewer.snapshot.wait_for(|snapshot| snapshot.closed))
            .await
            .unwrap()
            .unwrap();
        assert!(captures.subscribe(&backend, "fake-1", 30).is_err());
    }
}
