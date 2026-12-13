//! Frames from the Screenshot portal. One loop takes screenshots of the
//! whole desktop while any capture wants them; each display's capture crops
//! its monitor out of the latest. There is never more than one screenshot
//! request in flight, so a desktop that asks the person first shows one
//! dialog, not one per poll.

use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ashpd::desktop::screenshot::ScreenshotOptions;

use super::layout::{Layout, Rect};
use super::outputs::Output;
use super::{CLOSING, Portal, STOPPED};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::pipeline::ChangeFilter;
use crate::types::{Frame, PermissionState, PixelFormat};

/// At most four screenshots a second.
const INTERVAL: Duration = Duration::from_millis(250);
/// The loop stops this long after the last capture asked for a frame.
const IDLE: Duration = Duration::from_secs(2);
const RETRY: Duration = Duration::from_secs(1);
/// A screenshot unanswered this long waits for a person.
const ASKING: Duration = Duration::from_secs(3);

const REFUSED: &str = "This computer refused screenshots to Cogpit. Someone at this computer must allow them; a desktop that remembers a refusal has to be reset in its privacy settings first";
pub(super) const WAITING: &str =
    "Waiting for someone at this computer to allow screenshots in the dialog on its screen";

#[derive(Default)]
pub(super) struct Shots {
    state: Mutex<ShotState>,
    changed: Condvar,
}

/// A screenshot of the whole desktop, with what it was taken under.
#[derive(Clone)]
pub(super) struct Shot {
    frame: Arc<Frame>,
    /// The person's grant while it was taken.
    grant: u64,
    /// Every output while it was taken; `None` when the compositor did not
    /// say, or they changed meanwhile.
    outputs: Option<Arc<Vec<Output>>>,
}

#[derive(Default)]
struct ShotState {
    /// Bumped by every screenshot taken or failed.
    seq: u64,
    latest: Option<Result<Shot, ScreenError>>,
    /// The last screenshot taken.
    last: Option<Shot>,
    wanted: Option<Instant>,
    running: bool,
    /// When the screenshot in flight was asked for.
    asked: Option<Instant>,
    /// The grant now: a capture waiting under another one stops waiting.
    grant: u64,
}

impl Shots {
    fn lock(&self) -> MutexGuard<'_, ShotState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Screenshot pixels per logical unit in the last screenshot.
    pub fn scale(&self) -> Option<f64> {
        let last = self.lock().last.clone()?;
        Layout::scale(
            last.outputs.as_deref().map(Vec::as_slice),
            last.frame.width,
            last.frame.height,
        )
        .ok()
    }

    /// A screenshot waits for a person to answer the desktop's dialog. The
    /// portal answers no other call meanwhile.
    pub fn asking(&self) -> bool {
        self.lock().asked.is_some_and(|at| at.elapsed() >= ASKING)
    }

    /// Why frames cannot come now: a dialog waits, or the last screenshot
    /// was refused.
    pub fn blocked(&self) -> Option<(PermissionState, &'static str)> {
        if self.asking() {
            return Some((PermissionState::Prompt, WAITING));
        }
        let refused = matches!(&self.lock().latest, Some(Err(ScreenError::Permission(_))));
        refused.then_some((PermissionState::Denied, REFUSED))
    }

    /// The desktop stopped the session: captures waiting under an earlier
    /// grant than `grant` return at once.
    pub fn withdraw(&self, grant: u64) {
        self.lock().grant = grant;
        self.changed.notify_all();
    }

    /// Forgets a refusal so the next screenshot asks again.
    pub fn retry(&self) {
        let mut state = self.lock();
        if matches!(state.latest, Some(Err(_))) {
            state.latest = None;
        }
    }

    /// Waits until the loop has stopped, or `deadline`.
    pub fn settle(&self, deadline: Instant) {
        let mut state = self.lock();
        while state.running {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            state = self
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    fn seq(&self) -> u64 {
        self.lock().seq
    }

    /// The first screenshot after `seen` taken under `grant`, waiting up to
    /// `wait` for it. `Stopped` once the desktop stopped that grant.
    fn wait(
        &self,
        seen: u64,
        wait: Duration,
        grant: u64,
    ) -> Result<Option<(u64, Shot)>, ScreenError> {
        let deadline = Instant::now() + wait;
        let mut state = self.lock();
        loop {
            if state.grant != grant {
                return Err(ScreenError::Stopped(STOPPED.into()));
            }
            if state.seq > seen {
                match &state.latest {
                    Some(Ok(shot)) if shot.grant == grant => {
                        return Ok(Some((state.seq, shot.clone())));
                    }
                    Some(Err(error)) => return Err(error.clone()),
                    _ => {}
                }
            }
            if state.asked.is_some_and(|at| at.elapsed() >= ASKING) {
                return Err(ScreenError::Permission(WAITING.into()));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            state = self
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }
}

impl Portal {
    /// Starts the screenshot loop if it is not running.
    /// Moves the sessions' generation on and forgets who wanted
    /// screenshots, under the lock they are wanted under, so the loop
    /// takes none for what came before. The caller holds the state lock.
    /// Answers the generation that ended.
    pub(super) fn next_generation(&self) -> u64 {
        let mut shots = self.shots.lock();
        shots.wanted = None;
        let ended = self.generation();
        self.close.send_replace(ended + 1);
        ended
    }

    /// Wants screenshots for what started under `generation`; nothing once
    /// sharing ended after it.
    pub(super) fn want_shots(self: &Arc<Self>, generation: u64) {
        let mut state = self.shots.lock();
        if self.ending(generation) {
            return;
        }
        state.wanted = Some(Instant::now());
        if !state.running {
            state.running = true;
            let portal = Arc::clone(self);
            self.handle.spawn(async move { portal.shoot().await });
        }
    }

    /// Takes screenshots while captures want them and the person allows them.
    async fn shoot(self: Arc<Self>) {
        loop {
            let grant = self.allowed().ok();
            let generation = {
                let mut state = self.shots.lock();
                if grant.is_none() || state.wanted.is_none_or(|at| at.elapsed() >= IDLE) {
                    state.running = false;
                    self.shots.changed.notify_all();
                    return;
                }
                state.asked = Some(Instant::now());
                self.generation()
            };
            let started = Instant::now();
            // Outputs that moved while it was taken leave it uncroppable.
            let (taken, outputs) = self
                .steady(self.take_screenshot(generation), generation)
                .await;
            let outputs = outputs.ok().map(Arc::new);
            let pause = match &taken {
                Ok(_) => INTERVAL.saturating_sub(started.elapsed()),
                Err(error) => {
                    tracing::debug!(%error, "portal screenshot failed");
                    RETRY
                }
            };
            // Dropped when the person withdrew the grant meanwhile.
            let now = self.allowed().ok();
            {
                let mut state = self.shots.lock();
                state.asked = None;
                if let (Some(grant), true) = (grant, now == grant && !self.ending(generation)) {
                    let shot = taken.map(|frame| Shot {
                        frame: Arc::new(frame),
                        grant,
                        outputs,
                    });
                    if let Ok(shot) = &shot {
                        state.last = Some(shot.clone());
                    }
                    state.seq += 1;
                    state.latest = Some(shot);
                }
            }
            self.shots.changed.notify_all();
            tokio::select! {
                () = tokio::time::sleep(pause) => {}
                () = self.ended(generation) => {}
            }
        }
    }

    async fn take_screenshot(&self, generation: u64) -> Result<Frame, ScreenError> {
        // Asked for after sharing ended, it could outlive the core and leave its file.
        if self.ending(generation) {
            return Err(ScreenError::Unavailable(CLOSING.into()));
        }
        let options = ScreenshotOptions::default()
            .set_interactive(false)
            .set_modal(false);
        let response = match self.screenshot.screenshot(None, options).await {
            Ok(request) => request.response(),
            Err(error) => Err(error),
        };
        let screenshot = response.map_err(|error| match error {
            ashpd::Error::Response(_) => ScreenError::Permission(REFUSED.into()),
            error => self.failed(error),
        })?;
        let uri = screenshot.uri().as_str();
        let path = file_path(uri).ok_or_else(|| {
            ScreenError::Other(format!(
                "The desktop portal saved the screenshot somewhere Cogpit cannot read: {uri}"
            ))
        })?;
        tokio::task::spawn_blocking(move || read_screenshot(&path))
            .await
            .map_err(|error| {
                ScreenError::Other(format!("Reading the screenshot failed: {error}"))
            })?
    }

    fn crop(&self, display: &str, shot: &Shot) -> Result<Frame, ScreenError> {
        let layout = self.layout();
        let monitor = layout
            .monitor(display)
            .ok_or_else(|| ScreenError::DisplayNotFound(display.into()))?;
        let outputs = shot.outputs.as_deref().map(Vec::as_slice);
        let rect = layout
            .rect(monitor, outputs, shot.frame.width, shot.frame.height)
            .map_err(|reason| ScreenError::Unavailable(reason.into()))?;
        Ok(crop(&shot.frame, rect))
    }
}

pub(super) struct PortalCapture {
    portal: Arc<Portal>,
    display: String,
    /// The grant it was opened under.
    grant: u64,
    /// The sessions' generation it was opened under.
    generation: u64,
    seen: u64,
    filter: ChangeFilter,
}

impl PortalCapture {
    pub fn new(portal: &Arc<Portal>, display: &str, grant: u64, generation: u64) -> Self {
        Self {
            seen: portal.shots.seq(),
            portal: Arc::clone(portal),
            display: display.into(),
            grant,
            generation,
            filter: ChangeFilter::default(),
        }
    }
}

impl Capture for PortalCapture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        self.portal.showing(self.grant)?;
        if self.portal.ending(self.generation) {
            return Err(ScreenError::Unavailable(CLOSING.into()));
        }
        self.portal.want_shots(self.generation);
        let Some((seq, shot)) = self.portal.shots.wait(self.seen, timeout, self.grant)? else {
            return Ok(None);
        };
        self.seen = seq;
        self.portal.showing(self.grant)?;
        let frame = self.portal.crop(&self.display, &shot)?;
        Ok(self.filter.changed(&frame).then_some(frame))
    }
}

/// The local path a `file://` URI names.
pub(super) fn file_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if !rest.starts_with('/') {
        return None;
    }
    let hex = |digit: u8| char::from(digit).to_digit(16).map(|value| value as u8);
    let mut bytes = Vec::with_capacity(rest.len());
    let mut input = rest.bytes();
    while let Some(byte) = input.next() {
        if byte == b'%' {
            let high = hex(input.next()?)?;
            let low = hex(input.next()?)?;
            bytes.push(high << 4 | low);
        } else {
            bytes.push(byte);
        }
    }
    Some(PathBuf::from(OsString::from_vec(bytes)))
}

/// Reads the screenshot the portal saved, then deletes it.
fn read_screenshot(path: &Path) -> Result<Frame, ScreenError> {
    let bytes = std::fs::read(path);
    if let Err(error) = std::fs::remove_file(path) {
        tracing::debug!(%error, path = %path.display(), "could not delete a portal screenshot");
    }
    let bytes = bytes.map_err(|error| {
        ScreenError::Other(format!(
            "Could not read the screenshot at {}: {error}",
            path.display()
        ))
    })?;
    decode_png(&bytes)
}

pub(super) fn decode_png(bytes: &[u8]) -> Result<Frame, ScreenError> {
    let bad = |error: png::DecodingError| {
        ScreenError::Other(format!("The screenshot is not a readable PNG: {error}"))
    };
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(bad)?;
    let size = reader
        .output_buffer_size()
        .ok_or_else(|| ScreenError::Other("The screenshot is too large".into()))?;
    let mut buffer = vec![0; size];
    let info = reader.next_frame(&mut buffer).map_err(bad)?;
    let (width, height) = (info.width, info.height);
    let channels = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        png::ColorType::Indexed => {
            return Err(ScreenError::Other(
                "The screenshot's palette was not expanded".into(),
            ));
        }
    };
    let format = if channels == 4 || channels == 2 {
        PixelFormat::Rgba8
    } else {
        PixelFormat::Rgbx8
    };
    let row = width as usize * channels;
    let mut data = Vec::with_capacity(width as usize * height as usize * 4);
    for line in buffer.chunks(info.line_size).take(height as usize) {
        let line = &line[..row];
        match channels {
            4 => data.extend_from_slice(line),
            3 => line
                .as_chunks::<3>()
                .0
                .iter()
                .for_each(|[r, g, b]| data.extend_from_slice(&[*r, *g, *b, 0xff])),
            2 => {
                line.as_chunks::<2>().0.iter().for_each(|[gray, alpha]| {
                    data.extend_from_slice(&[*gray, *gray, *gray, *alpha])
                })
            }
            _ => line
                .iter()
                .for_each(|&gray| data.extend_from_slice(&[gray, gray, gray, 0xff])),
        }
    }
    Ok(Frame {
        width,
        height,
        stride: width as usize * 4,
        format,
        data,
    })
}

/// `rect` of `frame` as a frame of its own.
pub(super) fn crop(frame: &Frame, rect: Rect) -> Frame {
    let row = rect.width as usize * 4;
    let mut data = Vec::with_capacity(row * rect.height as usize);
    for y in rect.y..rect.y + rect.height {
        let at = y as usize * frame.stride + rect.x as usize * 4;
        data.extend_from_slice(&frame.data[at..at + row]);
    }
    Frame {
        width: rect.width,
        height: rect.height,
        stride: row,
        format: frame.format,
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32, color: png::ColorType, pixels: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(pixels).unwrap();
        writer.finish().unwrap();
        bytes
    }

    #[test]
    fn rgba_and_rgb_screenshots_decode_to_four_bytes_a_pixel() {
        let rgba = decode_png(&png(2, 1, png::ColorType::Rgba, &[1, 2, 3, 4, 5, 6, 7, 8])).unwrap();
        assert_eq!((rgba.width, rgba.height, rgba.stride), (2, 1, 8));
        assert_eq!(rgba.format, PixelFormat::Rgba8);
        assert_eq!(rgba.data, [1, 2, 3, 4, 5, 6, 7, 8]);
        rgba.validate().unwrap();

        let rgb = decode_png(&png(1, 2, png::ColorType::Rgb, &[9, 8, 7, 6, 5, 4])).unwrap();
        assert_eq!(rgb.format, PixelFormat::Rgbx8);
        assert_eq!(rgb.data, [9, 8, 7, 255, 6, 5, 4, 255]);
        assert_eq!(rgb.rgb_at(0, 1), [6, 5, 4]);

        let gray = decode_png(&png(1, 1, png::ColorType::Grayscale, &[42])).unwrap();
        assert_eq!(gray.data, [42, 42, 42, 255]);
    }

    #[test]
    fn garbage_is_not_a_screenshot() {
        assert!(matches!(
            decode_png(b"not a png"),
            Err(ScreenError::Other(_))
        ));
    }

    #[test]
    fn a_crop_copies_the_rows_of_its_rect() {
        let frame = Frame {
            width: 3,
            height: 2,
            stride: 12,
            format: PixelFormat::Bgra8,
            data: (0..24).collect(),
        };
        let cropped = crop(
            &frame,
            Rect {
                x: 1,
                y: 0,
                width: 2,
                height: 2,
            },
        );
        assert_eq!((cropped.width, cropped.height, cropped.stride), (2, 2, 8));
        assert_eq!(
            cropped.data,
            [4, 5, 6, 7, 8, 9, 10, 11, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert_eq!(cropped.format, PixelFormat::Bgra8);
    }

    fn one_pixel(grant: u64) -> Shot {
        Shot {
            frame: Arc::new(Frame {
                width: 1,
                height: 1,
                stride: 4,
                format: PixelFormat::Bgra8,
                data: vec![0; 4],
            }),
            grant,
            outputs: None,
        }
    }

    #[test]
    fn a_pending_screenshot_holds_a_poll_only_for_its_timeout() {
        let shots = Shots::default();
        shots.lock().asked = Some(Instant::now());
        let started = Instant::now();
        assert!(matches!(
            shots.wait(0, Duration::from_millis(250), 0),
            Ok(None)
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_screenshot_unanswered_for_long_waits_for_a_person() {
        let shots = Shots::default();
        shots.lock().asked = Some(Instant::now() - ASKING);
        assert!(matches!(
            shots.wait(0, Duration::from_millis(250), 0),
            Err(ScreenError::Permission(reason)) if reason == WAITING
        ));
        assert!(
            shots
                .blocked()
                .is_some_and(|(state, _)| state == PermissionState::Prompt)
        );
    }

    #[test]
    fn a_poll_returns_only_screenshots_newer_than_it_has_seen() {
        let shots = Arc::new(Shots::default());
        {
            let mut state = shots.lock();
            state.seq = 1;
            state.latest = Some(Ok(one_pixel(0)));
        }
        assert!(matches!(shots.wait(1, Duration::ZERO, 0), Ok(None)));
        let taker = Arc::clone(&shots);
        let taken = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            taker.lock().seq = 2;
            taker.changed.notify_all();
        });
        let (seq, _) = shots.wait(1, Duration::from_secs(5), 0).unwrap().unwrap();
        assert_eq!(seq, 2);
        taken.join().unwrap();

        shots.lock().latest = Some(Err(ScreenError::Permission(REFUSED.into())));
        assert!(matches!(
            shots.wait(0, Duration::ZERO, 0),
            Err(ScreenError::Permission(_))
        ));
        assert!(
            shots
                .blocked()
                .is_some_and(|(state, _)| state == PermissionState::Denied)
        );
        shots.retry();
        assert!(shots.blocked().is_none());
    }

    #[test]
    fn a_screenshot_from_before_a_stop_is_not_shown_after_the_resume() {
        let shots = Shots::default();
        {
            let mut state = shots.lock();
            state.seq = 1;
            state.latest = Some(Ok(one_pixel(0)));
        }
        // Published under grant 0, unread; the person stopped (grant 1) and
        // sharing started again.
        assert!(matches!(shots.wait(0, Duration::ZERO, 0), Ok(Some((1, _)))));
        shots.withdraw(1);
        assert!(matches!(
            shots.wait(0, Duration::ZERO, 0),
            Err(ScreenError::Stopped(_))
        ));
        assert!(matches!(shots.wait(0, Duration::ZERO, 1), Ok(None)));
    }

    #[test]
    fn a_capture_waiting_for_a_frame_ends_as_stopped_when_the_desktop_stops() {
        let shots = Arc::new(Shots::default());
        let waiting = Arc::clone(&shots);
        let started = Instant::now();
        let poll = std::thread::spawn(move || waiting.wait(0, Duration::from_secs(10), 0));
        std::thread::sleep(Duration::from_millis(50));
        shots.withdraw(1);
        assert!(matches!(poll.join().unwrap(), Err(ScreenError::Stopped(_))));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_stopping_core_waits_for_the_screenshot_loop_only_until_its_deadline() {
        let shots = Arc::new(Shots::default());
        shots.lock().running = true;
        let started = Instant::now();
        shots.settle(started + Duration::from_millis(100));
        assert!(started.elapsed() >= Duration::from_millis(100));

        let ending = Arc::clone(&shots);
        let loop_ends = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            ending.lock().running = false;
            ending.changed.notify_all();
        });
        let started = Instant::now();
        shots.settle(started + Duration::from_secs(10));
        assert!(started.elapsed() < Duration::from_secs(2));
        loop_ends.join().unwrap();
    }

    #[test]
    fn file_uris_become_paths() {
        assert_eq!(
            file_path("file:///home/me/Pictures/Screenshot.png"),
            Some(PathBuf::from("/home/me/Pictures/Screenshot.png"))
        );
        assert_eq!(
            file_path("file:///home/me/Bilder/Bildschirmfoto%20vom%202026-12-10%20%C3%A0.png"),
            Some(PathBuf::from(
                "/home/me/Bilder/Bildschirmfoto vom 2026-12-10 à.png"
            ))
        );
        assert_eq!(
            file_path("file://localhost/tmp/a.png"),
            Some(PathBuf::from("/tmp/a.png"))
        );
        assert_eq!(file_path("https://example.com/a.png"), None);
        assert_eq!(file_path("file://host/a.png"), None);
        assert_eq!(file_path("file:///a%2"), None);
        assert_eq!(file_path("file:///a%zz"), None);
    }

    #[test]
    fn reading_a_screenshot_deletes_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Screenshot.png");
        std::fs::write(&path, png(1, 1, png::ColorType::Rgb, &[1, 2, 3])).unwrap();
        let frame = read_screenshot(&path).unwrap();
        assert_eq!(frame.data, [1, 2, 3, 255]);
        assert!(!path.exists());
        assert!(matches!(read_screenshot(&path), Err(ScreenError::Other(_))));
    }
}
