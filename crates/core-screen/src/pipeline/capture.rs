//! One capture thread per display, shared by everyone watching it: streams
//! and screenshots subscribe, and the thread stops when the last of them
//! leaves. Subscribers see only the latest frame; each encodes it at its own
//! size and pace.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, RwLock};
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
const ENDED: &str = "Screen sharing was turned off";

/// What a display's capture holds right now.
#[derive(Debug, Clone, Default)]
pub(crate) struct Snapshot {
    /// Bumped on every frame and every error.
    pub seq: u64,
    pub frame: Option<Arc<Frame>>,
    /// Set while capturing fails; cleared by the next frame.
    pub error: Option<ScreenError>,
    /// The capture ended for good: shutdown, a crash, or the person stopped
    /// it from the system (`error` says which).
    pub closed: bool,
}

struct Shared {
    display: String,
    snapshot: watch::Sender<Snapshot>,
    fps: AtomicU32,
    stop: AtomicBool,
    thread: OnceLock<Thread>,
    /// Counts the looks at the screen (`next_frame` calls) as they begin.
    looks: AtomicU64,
    /// What the capture holds now was sampled no earlier than the start of
    /// this look. A call may hand back a sample it began in the call before
    /// (a DXGI readback, a wlroots frame in flight), so after a look `n` that
    /// is `n - 1`, or `n` for the first look of a capture just opened.
    sampled_since: watch::Sender<u64>,
    /// Callers waiting for a fresh sample; while any wait, skip pacing.
    waiting: AtomicUsize,
}

impl Shared {
    fn new(display: &str) -> Self {
        Self {
            display: display.into(),
            snapshot: watch::Sender::new(Snapshot::default()),
            fps: AtomicU32::new(1),
            stop: AtomicBool::new(false),
            thread: OnceLock::new(),
            looks: AtomicU64::new(0),
            sampled_since: watch::Sender::new(0),
            waiting: AtomicUsize::new(0),
        }
    }

    fn wake(&self) {
        if let Some(thread) = self.thread.get() {
            thread.unpark();
        }
    }

    /// Publishes a change, unless the capture already closed: nothing taken
    /// after that reaches anyone.
    fn publish(&self, update: impl FnOnce(&mut Snapshot)) {
        self.snapshot.send_if_modified(|snapshot| {
            if snapshot.closed {
                return false;
            }
            snapshot.seq += 1;
            update(snapshot);
            true
        });
    }

    /// Closes the capture as its thread ends, keeping the error that ended
    /// it, if any.
    fn close(&self) {
        self.publish(|snapshot| {
            snapshot.closed = true;
            snapshot.error.get_or_insert_with(|| {
                ScreenError::Unavailable("The screen capture stopped".into())
            });
        });
    }

    /// Ends this capture now with `error`. Its thread learns of it from the
    /// closed snapshot itself, so it cannot close it with a vaguer error.
    fn end(&self, error: ScreenError) {
        self.publish(|snapshot| {
            snapshot.closed = true;
            snapshot.error = Some(error);
        });
        self.wake();
    }

    fn ended(&self) -> bool {
        self.stop.load(Ordering::SeqCst) || self.snapshot.borrow().closed
    }

    /// Waits until `until`, or until someone wants a fresh look.
    fn pace(&self, until: Instant) {
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() || self.waiting.load(Ordering::SeqCst) > 0 || self.ended() {
                return;
            }
            std::thread::park_timeout(left);
        }
    }
}

#[derive(Default)]
struct Registry {
    live: Mutex<HashMap<String, Arc<Shared>>>,
    threads: Mutex<Vec<JoinHandle<()>>>,
    closed: AtomicBool,
    /// Sharing's generation, moved under `live` by [`Captures::end_all`]:
    /// a subscriber admitted before it is refused.
    sharing: AtomicU64,
    /// Held by a capture thread while it opens its capture, so ending
    /// every capture can wait for one opening on the desktop.
    opening: RwLock<()>,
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

    /// The person withdrew consent on `from`'s display: every capture ends
    /// with `error` at once, so a viewer that just switched displays hears it
    /// too. Subscribing takes the same lock, so a capture started meanwhile
    /// is either ended here or started after `from` had closed. A report
    /// from a capture an earlier sweep already ended changes nothing: the
    /// captures live now belong to a later sharing session.
    fn end_all(&self, from: &Arc<Shared>, error: &ScreenError) {
        let mut live = lock(&self.live);
        if !live
            .get(&from.display)
            .is_some_and(|current| Arc::ptr_eq(current, from))
        {
            return;
        }
        for shared in std::mem::take(&mut *live).values() {
            shared.end(error.clone());
        }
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
        self.shared.close();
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
    /// Looks begun when this subscription began: a fresh frame needs a
    /// sample from a later one.
    looks: u64,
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

    /// A frame sampled after this subscription began, or the error that
    /// stopped the capture. The frame a shared capture already holds can be
    /// older than an action the caller just took.
    pub async fn fresh_frame(&mut self, timeout: Duration) -> Result<Arc<Frame>, ScreenError> {
        let mark = self.looks;
        self.shared.waiting.fetch_add(1, Ordering::SeqCst);
        let _waiting = Waiting(&self.shared);
        self.shared.wake();
        let since = self.since;
        let mut sampled = self.shared.sampled_since.subscribe();
        let snapshot = &mut self.snapshot;
        let wait = async {
            loop {
                {
                    let current = snapshot.borrow_and_update();
                    if let Some(error) = &current.error
                        && (current.seq > since || current.closed)
                    {
                        return Err(error.clone());
                    }
                    if *sampled.borrow_and_update() > mark
                        && let (Some(frame), None) = (&current.frame, &current.error)
                    {
                        return Ok(frame.clone());
                    }
                }
                tokio::select! {
                    changed = snapshot.changed() => if changed.is_err() {
                        return Err(ScreenError::Unavailable("The screen capture stopped".into()));
                    },
                    _ = sampled.changed() => {}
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

/// Counts one caller of `fresh_frame` in `Shared::waiting` until it returns.
struct Waiting<'a>(&'a Shared);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.waiting.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Captures {
    /// Subscribes to `display`'s capture, starting it if nobody watches it
    /// yet, for a caller admitted under sharing generation `admitted`.
    pub fn subscribe(
        &self,
        backend: &Arc<dyn Backend>,
        display: &str,
        fps: u32,
        admitted: u64,
    ) -> Result<Subscription, ScreenError> {
        let mut live = lock(&self.registry.live);
        // Checked under the lock `close` and `end_all` sweep with, so a
        // capture started here is either swept or never started.
        if self.registry.closed.load(Ordering::SeqCst) {
            return Err(ScreenError::Unavailable("Cogpit is shutting down".into()));
        }
        if self.registry.sharing.load(Ordering::SeqCst) != admitted {
            return Err(ScreenError::Unavailable(ENDED.into()));
        }
        let shared = match live.get(display) {
            Some(shared) => shared.clone(),
            None => {
                let shared = self.start(backend.clone(), display)?;
                live.insert(display.into(), shared.clone());
                shared
            }
        };
        // Read before the receiver exists: until then a capture this call
        // just started cannot begin a look, so its first look counts.
        let looks = shared.looks.load(Ordering::SeqCst);
        let snapshot = shared.snapshot.subscribe();
        let since = snapshot.borrow().seq;
        if snapshot.borrow().error.is_some() {
            shared.wake();
        }
        let subscription = Subscription {
            snapshot,
            since,
            looks,
            shared,
        };
        subscription.raise_fps(fps);
        Ok(subscription)
    }

    fn start(&self, backend: Arc<dyn Backend>, display: &str) -> Result<Arc<Shared>, ScreenError> {
        let shared = Arc::new(Shared::new(display));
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
        Self::stop(live);
    }

    /// Sharing went off, moving its generation to `sharing`: every capture
    /// ends, and a subscriber admitted before is refused.
    pub fn end_all(&self, sharing: u64) {
        let live = {
            let mut live = lock(&self.registry.live);
            self.registry.sharing.fetch_max(sharing, Ordering::SeqCst);
            std::mem::take(&mut *live)
        };
        Self::stop(live);
    }

    /// Makes `display`'s capture try again at once if it is failing, as
    /// after the display woke, instead of when its back-off ends.
    pub fn retry(&self, display: &str) {
        if let Some(shared) = lock(&self.registry.live).get(display)
            && shared.snapshot.borrow().error.is_some()
        {
            shared.wake();
        }
    }

    /// Waits for a capture opening on the desktop now. After
    /// [`Captures::end_all`], what it opens is ended, and no capture ended
    /// there opens after this.
    pub fn settle_opening(&self) {
        drop(
            self.registry
                .opening
                .write()
                .unwrap_or_else(PoisonError::into_inner),
        );
    }

    fn stop(live: HashMap<String, Arc<Shared>>) {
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
    let mut opened = false;
    loop {
        if shared.ended() {
            return;
        }
        if shared.snapshot.receiver_count() == 0 {
            capture = None;
            if retirement.registry.retire(shared) {
                return;
            }
            continue;
        }
        let mut look = None;
        let failure = match capture.as_mut() {
            None => {
                let _opening = retirement
                    .registry
                    .opening
                    .read()
                    .unwrap_or_else(PoisonError::into_inner);
                // Once `end_all` has run, it is ended or never opens.
                if shared.ended() {
                    return;
                }
                match backend.open_capture(&shared.display, &OPTIONS) {
                    Ok(new) => {
                        capture = Some(new);
                        opened = true;
                        None
                    }
                    Err(error) => Some(error),
                }
            }
            Some(active) => {
                if let Some(at) = last_frame {
                    let interval =
                        Duration::from_secs(1) / shared.fps.load(Ordering::SeqCst).max(1);
                    shared.pace(at + interval);
                }
                let n = shared.looks.fetch_add(1, Ordering::SeqCst) + 1;
                look = Some(if std::mem::take(&mut opened) {
                    n
                } else {
                    n - 1
                });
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
        let failed = failure.is_some();
        if let Some(error) = failure {
            tracing::debug!(display = %shared.display, %error, "screen capture failed");
            capture = None;
            if matches!(error, ScreenError::Stopped(_)) {
                shared.end(error.clone());
                retirement.registry.end_all(shared, &error);
                return;
            }
            shared.publish(|snapshot| snapshot.error = Some(error));
        }
        if let Some(since) = look {
            shared.sampled_since.send_replace(since);
        }
        if failed {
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
        let mut first = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        let mut second = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        first.fresh_frame(WAIT).await.unwrap();
        second.fresh_frame(WAIT).await.unwrap();
        assert_eq!(fake.active_captures(), 1);

        let mut other = captures.subscribe(&backend, "fake-2", 30, 0).unwrap();
        assert_eq!(other.fresh_frame(WAIT).await.unwrap().width, 1920);
        until(|| fake.active_captures() == 2).await;

        drop(first);
        drop(other);
        until(|| fake.active_captures() == 1).await;
        drop(second);
        until(|| fake.active_captures() == 0).await;

        // A new viewer starts it again.
        let mut again = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        again.fresh_frame(WAIT).await.unwrap();
        assert_eq!(fake.active_captures(), 1);
        captures.close(WAIT);
        assert_eq!(fake.active_captures(), 0);
    }

    #[tokio::test]
    async fn new_frames_reach_subscribers() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 60, 0).unwrap();
        let first = viewer.fresh_frame(WAIT).await.unwrap();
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
    async fn a_screenshot_joining_a_capture_gets_a_frame_from_after_it_arrived() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 1, 0).unwrap();
        let held = viewer.fresh_frame(WAIT).await.unwrap();
        // The capture paces itself to one frame a second, still holding `held`.
        backend
            .inject("fake-1", &InputEvent::Move { x: 0.5, y: 0.5 })
            .unwrap();
        let mut screenshot = captures.subscribe(&backend, "fake-1", 1, 0).unwrap();
        let taken = tokio::time::timeout(Duration::from_millis(800), screenshot.fresh_frame(WAIT))
            .await
            .expect("it did not wait out the pacing")
            .unwrap();
        assert!(!Arc::ptr_eq(&held, &taken));
        captures.close(WAIT);
    }

    #[tokio::test]
    async fn screenshots_of_an_unchanged_display_need_no_change() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut stream = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        let held = stream.fresh_frame(WAIT).await.unwrap();
        for _ in 0..2 {
            let mut screenshot = captures.subscribe(&backend, "fake-1", 1, 0).unwrap();
            let taken = tokio::time::timeout(Duration::from_secs(2), screenshot.fresh_frame(WAIT))
                .await
                .expect("an unchanged display still answers")
                .unwrap();
            assert!(Arc::ptr_eq(&held, &taken));
        }
        captures.close(WAIT);
    }

    /// Hands back, in each call, the sample it began in the call before,
    /// like a DXGI readback or a wlroots frame in flight. Calls after the
    /// first wait until the test lets them finish.
    #[derive(Default)]
    struct Pipeline {
        screen: AtomicU64,
        calls: AtomicU64,
        /// Calls up to this one may finish.
        released: Mutex<u64>,
        release: std::sync::Condvar,
    }

    impl Pipeline {
        fn release(&self, up_to: u64) {
            *lock(&self.released) = up_to;
            self.release.notify_all();
        }
    }

    struct Pipelined(Arc<Pipeline>);

    struct PipelinedCapture {
        pipeline: Arc<Pipeline>,
        pending: Option<u64>,
        last: Option<u64>,
    }

    impl Backend for Pipelined {
        fn name(&self) -> &'static str {
            "pipelined"
        }

        fn status(&self) -> crate::types::BackendStatus {
            crate::types::BackendStatus::ready(false)
        }

        fn displays(&self) -> Result<Vec<crate::types::DisplayInfo>, ScreenError> {
            Ok(Vec::new())
        }

        fn open_capture(
            &self,
            _display: &str,
            _options: &CaptureOptions,
        ) -> Result<Box<dyn Capture>, ScreenError> {
            Ok(Box::new(PipelinedCapture {
                pipeline: self.0.clone(),
                pending: None,
                last: None,
            }))
        }

        fn inject(&self, _display: &str, _event: &InputEvent) -> Result<(), ScreenError> {
            Err(ScreenError::Unsupported)
        }
    }

    impl Capture for PipelinedCapture {
        fn next_frame(&mut self, _timeout: Duration) -> Result<Option<Frame>, ScreenError> {
            let pipeline = &self.pipeline;
            let call = pipeline.calls.fetch_add(1, Ordering::SeqCst) + 1;
            // The first call samples and answers at once; later ones answer
            // with the sample begun in the call before.
            let now = pipeline.screen.load(Ordering::SeqCst);
            let sample = self.pending.replace(now).unwrap_or(now);
            if call > 1 {
                let released = lock(&pipeline.released);
                drop(
                    pipeline
                        .release
                        .wait_timeout_while(released, WAIT, |released| *released < call)
                        .unwrap(),
                );
            }
            if self.last == Some(sample) {
                return Ok(None);
            }
            self.last = Some(sample);
            Ok(Some(Frame {
                width: 1,
                height: 1,
                stride: 4,
                format: crate::types::PixelFormat::Bgrx8,
                data: vec![sample as u8, 0, 0, 0],
            }))
        }
    }

    #[tokio::test]
    async fn a_sample_begun_before_a_screenshot_is_not_fresh() {
        let pipeline = Arc::new(Pipeline::default());
        pipeline.screen.store(1, Ordering::SeqCst);
        let backend: Arc<dyn Backend> = Arc::new(Pipelined(pipeline.clone()));
        let captures = Captures::default();
        let mut stream = captures.subscribe(&backend, "one", 30, 0).unwrap();
        assert_eq!(stream.fresh_frame(WAIT).await.unwrap().data[0], 1);
        // The second look has sampled the screen and is held; the screen
        // changes, and a screenshot asks while that look is in flight.
        until(|| pipeline.calls.load(Ordering::SeqCst) == 2).await;
        pipeline.screen.store(2, Ordering::SeqCst);
        let mut screenshot = captures.subscribe(&backend, "one", 1, 0).unwrap();
        let shared = screenshot.shared.clone();
        let taken =
            tokio::spawn(async move { screenshot.fresh_frame(WAIT).await.map(|f| f.data[0]) });
        until(|| shared.waiting.load(Ordering::SeqCst) > 0).await;
        // The held look and the next finish; the one after waits, so the
        // screenshot answers from what those two found if it takes them.
        pipeline.release(3);
        until(|| pipeline.calls.load(Ordering::SeqCst) == 4).await;
        let deadline = Instant::now() + Duration::from_millis(500);
        while !taken.is_finished() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        pipeline.release(u64::MAX);
        assert_eq!(taken.await.unwrap().unwrap(), 2);
        captures.close(WAIT);
    }

    #[tokio::test]
    async fn an_unknown_display_reports_its_error() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "nope", 30, 0).unwrap();
        assert_eq!(
            viewer.fresh_frame(WAIT).await.unwrap_err(),
            ScreenError::DisplayNotFound("nope".into())
        );
        captures.close(WAIT);
    }

    #[tokio::test]
    async fn a_capture_the_person_stopped_ends_every_capture_and_none_reopens() {
        let (fake, backend) = fake();
        let captures = Captures::default();
        let mut first = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        let mut second = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        let mut other = captures.subscribe(&backend, "fake-2", 30, 0).unwrap();
        for viewer in [&mut first, &mut second, &mut other] {
            viewer.fresh_frame(WAIT).await.unwrap();
        }

        // The person stops one display; every capture ends.
        fake.stop_captures(Some("fake-1")).unwrap();
        for viewer in [&mut first, &mut second, &mut other] {
            let error = tokio::time::timeout(WAIT, viewer.snapshot.wait_for(|s| s.closed))
                .await
                .unwrap()
                .unwrap()
                .error
                .clone();
            assert!(matches!(error, Some(ScreenError::Stopped(_))), "{error:?}");
            assert!(matches!(
                viewer.fresh_frame(WAIT).await,
                Err(ScreenError::Stopped(_))
            ));
        }
        // Its viewers are still there, and it does not open again for them.
        until(|| fake.active_captures() == 0).await;
        tokio::time::sleep(RETRY_FIRST * 2).await;
        assert_eq!(fake.active_captures(), 0);

        let mut again = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        again.fresh_frame(WAIT).await.unwrap();
        captures.close(WAIT);
    }

    #[test]
    fn a_capture_the_person_ended_keeps_that_reason_as_its_thread_closes() {
        let shared = Shared::new("fake-1");
        shared.end(ScreenError::Stopped("stopped".into()));
        assert!(shared.ended());
        shared.close();
        assert!(matches!(
            shared.snapshot.borrow().error,
            Some(ScreenError::Stopped(_))
        ));
    }

    #[test]
    fn a_late_report_from_an_ended_capture_leaves_a_new_session_alone() {
        let registry = Registry::default();
        let stopped = ScreenError::Stopped("stopped".into());
        let (first, second) = (
            Arc::new(Shared::new("fake-1")),
            Arc::new(Shared::new("fake-2")),
        );
        lock(&registry.live).extend([
            ("fake-1".to_owned(), first.clone()),
            ("fake-2".to_owned(), second.clone()),
        ]);
        registry.end_all(&first, &stopped);
        assert!(second.snapshot.borrow().closed);
        assert!(lock(&registry.live).is_empty());

        // Sharing is turned on again; then the second capture's own report
        // of the same stop arrives.
        let fresh = Arc::new(Shared::new("fake-1"));
        lock(&registry.live).insert("fake-1".into(), fresh.clone());
        registry.end_all(&second, &stopped);
        assert!(!fresh.snapshot.borrow().closed);
        assert_eq!(lock(&registry.live).len(), 1);
    }

    #[tokio::test]
    async fn closing_tells_subscribers_and_refuses_new_ones() {
        let (_fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        viewer.fresh_frame(WAIT).await.unwrap();
        captures.close(WAIT);
        tokio::time::timeout(WAIT, viewer.snapshot.wait_for(|snapshot| snapshot.closed))
            .await
            .unwrap()
            .unwrap();
        assert!(captures.subscribe(&backend, "fake-1", 30, 0).is_err());
    }

    #[tokio::test]
    async fn sharing_going_off_ends_captures_and_refuses_subscribers_admitted_before() {
        let (fake, backend) = fake();
        let captures = Captures::default();
        let mut viewer = captures.subscribe(&backend, "fake-1", 30, 0).unwrap();
        viewer.fresh_frame(WAIT).await.unwrap();
        captures.end_all(1);
        tokio::time::timeout(WAIT, viewer.snapshot.wait_for(|snapshot| snapshot.closed))
            .await
            .unwrap()
            .unwrap();
        until(|| fake.active_captures() == 0).await;
        assert!(captures.subscribe(&backend, "fake-1", 30, 0).is_err());
        // A release that read its generation earlier never moves it back.
        captures.end_all(2);
        captures.end_all(1);
        assert!(captures.subscribe(&backend, "fake-1", 30, 1).is_err());
        let mut again = captures.subscribe(&backend, "fake-1", 30, 2).unwrap();
        again.fresh_frame(WAIT).await.unwrap();
    }
}
