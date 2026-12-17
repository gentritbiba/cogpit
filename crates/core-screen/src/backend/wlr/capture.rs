//! Capturing one output into shared memory, with `ext-image-copy-capture`
//! where the compositor offers it and `wlr-screencopy` otherwise. Both wait
//! for damage after the first frame, so an idle screen sends nothing.

use std::fs::File;
use std::os::fd::AsFd;
use std::os::unix::fs::FileExt;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use rustix::fs::MemfdFlags;
use wayland_client::protocol::wl_output::{Transform, WlOutput};
use wayland_client::protocol::wl_shm::Format;
use wayland_client::protocol::{wl_buffer, wl_shm_pool};
use wayland_client::{Connection, Dispatch, Proxy, QueueHandle, WEnum};
use wayland_protocols::ext::image_capture_source::v1::client::ext_image_capture_source_v1::ExtImageCaptureSourceV1;
use wayland_protocols::ext::image_copy_capture::v1::client::{
    ext_image_copy_capture_frame_v1, ext_image_copy_capture_manager_v1,
    ext_image_copy_capture_session_v1,
};
use wayland_protocols_wlr::screencopy::v1::client::{
    zwlr_screencopy_frame_v1, zwlr_screencopy_manager_v1,
};

use super::client::{Client, Handler};
use super::hyprland;
use super::image::{self, Raw};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::types::{CaptureOptions, Frame};

/// How long a first frame may be missing before we ask whether the
/// display is asleep (compositors render nothing for a powered-off output),
/// and how often we ask again while the compositor does not answer.
const POWER_WAIT: Duration = Duration::from_secs(1);
/// The most a diagnostic probe takes of a frame wait.
const PROBE: Duration = Duration::from_millis(200);
/// How long a first frame may be missing before Hyprland's permission
/// prompt is named as the reason.
const PERMISSION_WAIT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Failure {
    /// The buffer no longer fits (the mode changed); try again with a new one.
    BufferConstraints,
    /// The output went away.
    Stopped,
    Unknown,
}

/// What a frame's events said so far.
#[derive(Debug, Default)]
pub(super) struct FrameState {
    /// `wlr-screencopy`: the buffer to copy into, once described.
    pub shm: Option<Spec>,
    pub described: bool,
    pub transform: Option<Transform>,
    pub y_invert: bool,
    pub outcome: Option<Result<(), Failure>>,
}

/// An `ext` session's buffer constraints.
#[derive(Debug, Default)]
pub(super) struct SessionState {
    pending_size: Option<(u32, u32)>,
    pending_formats: Vec<Format>,
    pub constraints: Option<((u32, u32), Vec<Format>)>,
    pub stopped: bool,
}

/// A shared-memory buffer's layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Spec {
    pub format: Format,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
}

impl Spec {
    fn size(self) -> usize {
        self.stride as usize * self.height as usize
    }
}

struct ShmBuffer {
    spec: Spec,
    file: File,
    pool: wl_shm_pool::WlShmPool,
    buffer: wl_buffer::WlBuffer,
    /// Not yet captured into, so the whole of it counts as damaged.
    fresh: bool,
}

impl ShmBuffer {
    fn new(client: &Client, spec: Spec) -> Result<Self, ScreenError> {
        let failed = |error: std::io::Error| {
            ScreenError::Other(format!("could not make a buffer for the screen: {error}"))
        };
        let shm = client
            .globals
            .shm
            .as_ref()
            .ok_or_else(|| ScreenError::Other("the compositor offers no wl_shm".into()))?;
        let size = i32::try_from(spec.size())
            .map_err(|_| ScreenError::Other("the display is too large to capture".into()))?;
        let fd = rustix::fs::memfd_create("cogpit-screen", MemfdFlags::CLOEXEC)
            .map_err(|error| failed(error.into()))?;
        rustix::fs::ftruncate(&fd, spec.size() as u64).map_err(|error| failed(error.into()))?;
        let pool = shm.create_pool(fd.as_fd(), size, &client.qh, ());
        let buffer = pool.create_buffer(
            0,
            spec.width as i32,
            spec.height as i32,
            spec.stride as i32,
            spec.format,
            &client.qh,
            (),
        );
        Ok(Self {
            spec,
            file: File::from(fd),
            pool,
            buffer,
            fresh: true,
        })
    }

    fn read(&self) -> Result<Raw, ScreenError> {
        let mut data = vec![0; self.spec.size()];
        self.file
            .read_exact_at(&mut data, 0)
            .map_err(|error| ScreenError::Other(format!("could not read the screen: {error}")))?;
        Ok(Raw {
            width: self.spec.width,
            height: self.spec.height,
            stride: self.spec.stride as usize,
            format: self.spec.format,
            data,
        })
    }
}

impl Drop for ShmBuffer {
    fn drop(&mut self) {
        self.buffer.destroy();
        self.pool.destroy();
    }
}

enum Method {
    Ext {
        session: ext_image_copy_capture_session_v1::ExtImageCopyCaptureSessionV1,
        source: ExtImageCaptureSourceV1,
        id: u64,
    },
    Screencopy {
        manager: zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1,
        cursor: bool,
    },
}

enum InFlight {
    Ext(ext_image_copy_capture_frame_v1::ExtImageCopyCaptureFrameV1),
    Screencopy {
        frame: zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1,
        copying: bool,
    },
}

impl InFlight {
    fn destroy(&self) {
        match self {
            Self::Ext(frame) => frame.destroy(),
            Self::Screencopy { frame, .. } => frame.destroy(),
        }
    }
}

pub(super) struct OutputCapture {
    client: Arc<Client>,
    display: String,
    output: WlOutput,
    method: Method,
    buffer: Option<ShmBuffer>,
    frame: Option<(u64, InFlight)>,
    delivered: bool,
    opened: Instant,
    power: PowerCheck,
    asked_permission: bool,
}

/// When a capture still without a first frame asks whether its display is
/// off: [`POWER_WAIT`] after it opened, then again as often until the
/// compositor answers (another power control of Cogpit's can hold it up).
#[derive(Debug, Default)]
struct PowerCheck {
    answered: bool,
    asked: Option<Instant>,
}

impl PowerCheck {
    fn due(&self, opened: Instant, now: Instant) -> bool {
        !self.answered && now.duration_since(self.asked.unwrap_or(opened)) >= POWER_WAIT
    }

    fn asked(&mut self, answered: bool, now: Instant) {
        self.answered = answered;
        self.asked = Some(now);
    }
}

/// Which protocol a capture uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Protocol {
    Ext,
    Screencopy,
}

impl OutputCapture {
    pub fn open(
        client: Arc<Client>,
        display: &str,
        output: WlOutput,
        protocol: Protocol,
        options: &CaptureOptions,
    ) -> Result<Self, ScreenError> {
        let globals = &client.globals;
        let method = match (protocol, &globals.ext_capture, &globals.screencopy) {
            (Protocol::Ext, Some((manager, sources)), _) => {
                let id = client.shared.next_id();
                client.shared.update(|state| {
                    state.sessions.insert(id, SessionState::default());
                });
                let source = sources.create_source(&output, &client.qh, ());
                let paint = if options.cursor {
                    ext_image_copy_capture_manager_v1::Options::PaintCursors
                } else {
                    ext_image_copy_capture_manager_v1::Options::empty()
                };
                let session = manager.create_session(&source, paint, &client.qh, id);
                Method::Ext {
                    session,
                    source,
                    id,
                }
            }
            (_, _, Some(manager)) => Method::Screencopy {
                manager: manager.clone(),
                cursor: options.cursor,
            },
            _ => return Err(ScreenError::Unsupported),
        };
        client.flush()?;
        Ok(Self {
            client,
            display: display.into(),
            output,
            method,
            buffer: None,
            frame: None,
            delivered: false,
            opened: Instant::now(),
            power: PowerCheck::default(),
            asked_permission: false,
        })
    }

    fn buffer_for(&mut self, spec: Spec) -> Result<&mut ShmBuffer, ScreenError> {
        if !image::readable(spec.format) {
            return Err(ScreenError::Other(format!(
                "The compositor offers the screen in a pixel format Cogpit cannot read ({:?})",
                spec.format
            )));
        }
        if self
            .buffer
            .as_ref()
            .is_none_or(|buffer| buffer.spec != spec)
        {
            self.buffer = Some(ShmBuffer::new(&self.client, spec)?);
        }
        Ok(self.buffer.as_mut().expect("just made"))
    }

    /// Asks for the next frame. `false` when an `ext` session has not said
    /// what buffer it wants yet.
    fn start(&mut self, deadline: Instant) -> Result<bool, ScreenError> {
        let id = self.client.shared.next_id();
        match &self.method {
            Method::Ext {
                session,
                id: session_id,
                ..
            } => {
                let session = session.clone();
                let session_id = *session_id;
                let constraints = self.client.shared.wait(deadline, |state| {
                    let session = state.sessions.get(&session_id)?;
                    if session.stopped {
                        return Some(Err(()));
                    }
                    session.constraints.clone().map(Ok)
                })?;
                let ((width, height), formats) = match constraints {
                    None => return Ok(false),
                    Some(Err(())) => return Err(gone()),
                    Some(Ok(constraints)) => constraints,
                };
                let Some(format) = image::choose(&formats) else {
                    // Sway offers no formats at all for an output switched off.
                    self.check_power(PROBE)?;
                    return Err(ScreenError::Other(format!(
                        "The compositor offers the screen only in pixel formats Cogpit cannot read ({formats:?})"
                    )));
                };
                let spec = Spec {
                    format,
                    width,
                    height,
                    stride: width * 4,
                };
                let client = self.client.clone();
                let buffer = self.buffer_for(spec)?;
                client.shared.update(|state| {
                    state.frames.insert(id, FrameState::default());
                });
                let qh = &client.qh;
                let frame = session.create_frame(qh, id);
                frame.attach_buffer(&buffer.buffer);
                if buffer.fresh {
                    frame.damage_buffer(0, 0, width as i32, height as i32);
                    buffer.fresh = false;
                }
                frame.capture();
                self.frame = Some((id, InFlight::Ext(frame)));
            }
            Method::Screencopy { manager, cursor } => {
                self.client.shared.update(|state| {
                    state.frames.insert(id, FrameState::default());
                });
                let frame =
                    manager.capture_output(i32::from(*cursor), &self.output, &self.client.qh, id);
                self.frame = Some((
                    id,
                    InFlight::Screencopy {
                        frame,
                        copying: false,
                    },
                ));
            }
        }
        self.client.flush()?;
        Ok(true)
    }

    fn finish(&mut self) {
        if let Some((id, frame)) = self.frame.take() {
            frame.destroy();
            self.client.shared.update(|state| {
                state.frames.remove(&id);
            });
        }
    }

    /// Asks once per capture why a first frame is late, inside the frame
    /// budget: a display switched off, or Hyprland's permission prompt.
    fn diagnose(&mut self, deadline: Instant) -> Result<(), ScreenError> {
        let left = deadline
            .saturating_duration_since(Instant::now())
            .min(PROBE);
        if self.delivered || left.is_zero() {
            return Ok(());
        }
        let now = Instant::now();
        if self.power.due(self.opened, now) {
            let answered = self.check_power(left)?;
            self.power.asked(answered, now);
        } else if now.duration_since(self.opened) >= PERMISSION_WAIT
            && !self.asked_permission
            && !self.client.captured.load(Ordering::SeqCst)
            && let Some(instance) = &self.client.hyprland
        {
            // Without an answer (the IPC is busy with another question or
            // slow), ask again on the next call.
            let enforced = hyprland::enforces_permissions(instance, left);
            self.asked_permission = enforced.is_some();
            if enforced == Some(true) {
                return Err(ScreenError::Permission(hyprland::waiting_reason()));
            }
        }
        Ok(())
    }

    /// Fails when the display is switched off: compositors render nothing
    /// for it, so its frames wait forever or fail. `Ok(false)` when the
    /// compositor did not answer in time.
    fn check_power(&self, within: Duration) -> Result<bool, ScreenError> {
        if self.client.globals.output_power.is_none() {
            return Ok(true);
        }
        match self.client.powered(&self.output, within) {
            Some(false) => Err(ScreenError::Asleep(format!(
                "The display {} is switched off to save power; wake it to show it again",
                self.display
            ))),
            Some(true) => Ok(true),
            None => Ok(false),
        }
    }
}

/// What the frame in flight is waiting on.
enum Next {
    /// `wlr-screencopy` described its buffer; copy into it.
    Copy(Spec),
    Done(Result<(Option<Transform>, bool), Failure>),
}

impl Capture for OutputCapture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let deadline = Instant::now() + timeout;
        self.diagnose(deadline)?;
        loop {
            if self.frame.is_none() && !self.start(deadline)? {
                return Ok(None);
            }
            let Some((id, _)) = &self.frame else {
                unreachable!("a frame was just started");
            };
            let id = *id;
            let copying = !matches!(
                self.frame,
                Some((_, InFlight::Screencopy { copying: false, .. }))
            );
            let next = self.client.shared.wait(deadline, |state| {
                let frame = state.frames.get(&id)?;
                if let Some(outcome) = frame.outcome {
                    return Some(Next::Done(
                        outcome.map(|()| (frame.transform, frame.y_invert)),
                    ));
                }
                if !copying && frame.described {
                    return Some(
                        frame
                            .shm
                            .map_or(Next::Done(Err(Failure::Unknown)), Next::Copy),
                    );
                }
                None
            })?;
            match next {
                None => return Ok(None),
                Some(Next::Copy(spec)) => {
                    let with_damage = self.delivered;
                    let buffer = self.buffer_for(spec)?.buffer.clone();
                    if let Some((
                        _,
                        InFlight::Screencopy {
                            frame,
                            copying: sent,
                        },
                    )) = &mut self.frame
                    {
                        if with_damage && frame.version() >= 2 {
                            frame.copy_with_damage(&buffer);
                        } else {
                            frame.copy(&buffer);
                        }
                        *sent = true;
                    }
                    self.client.flush()?;
                }
                Some(Next::Done(Ok((transform, y_invert)))) => {
                    self.finish();
                    let transform = transform.unwrap_or_else(|| {
                        let state = self.client.shared.lock();
                        state
                            .outputs
                            .values()
                            .find(|output| output.proxy == self.output)
                            .map(|output| output.info.transform())
                            .unwrap_or(Transform::Normal)
                    });
                    let raw = self
                        .buffer
                        .as_ref()
                        .ok_or_else(|| ScreenError::Other("the frame had no buffer".into()))?
                        .read()?;
                    self.delivered = true;
                    self.client.captured.store(true, Ordering::SeqCst);
                    return Ok(Some(image::to_frame(raw, transform, y_invert)));
                }
                Some(Next::Done(Err(failure))) => {
                    self.finish();
                    if let Some(buffer) = &mut self.buffer {
                        buffer.fresh = true;
                    }
                    let output_gone = !self
                        .client
                        .shared
                        .lock()
                        .outputs
                        .values()
                        .any(|output| output.proxy == self.output);
                    match failure {
                        _ if output_gone => return Err(gone()),
                        Failure::Stopped => return Err(gone()),
                        Failure::BufferConstraints => self.buffer = None,
                        Failure::Unknown => {
                            let left = deadline.saturating_duration_since(Instant::now());
                            self.check_power(left.min(PROBE))?;
                            return Err(ScreenError::Other(
                                "The compositor could not copy the screen".into(),
                            ));
                        }
                    }
                }
            }
        }
    }
}

fn gone() -> ScreenError {
    ScreenError::Unavailable("The display was disconnected".into())
}

impl Drop for OutputCapture {
    fn drop(&mut self) {
        self.finish();
        self.buffer = None;
        if let Method::Ext {
            session,
            source,
            id,
        } = &self.method
        {
            session.destroy();
            source.destroy();
            let id = *id;
            self.client.shared.update(|state| {
                state.sessions.remove(&id);
            });
        }
        let _ = self.client.flush();
    }
}

impl Dispatch<ext_image_copy_capture_session_v1::ExtImageCopyCaptureSessionV1, u64> for Handler {
    fn event(
        handler: &mut Self,
        _: &ext_image_copy_capture_session_v1::ExtImageCopyCaptureSessionV1,
        event: ext_image_copy_capture_session_v1::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use ext_image_copy_capture_session_v1::Event;
        handler.shared.update(|state| {
            let Some(session) = state.sessions.get_mut(id) else {
                return;
            };
            match event {
                Event::BufferSize { width, height } => session.pending_size = Some((width, height)),
                Event::ShmFormat {
                    format: WEnum::Value(format),
                } => session.pending_formats.push(format),
                Event::Done => {
                    let formats = std::mem::take(&mut session.pending_formats);
                    if let Some(size) = session.pending_size.take() {
                        session.constraints = Some((size, formats));
                    }
                }
                Event::Stopped => session.stopped = true,
                _ => {}
            }
        });
    }
}

impl Dispatch<ext_image_copy_capture_frame_v1::ExtImageCopyCaptureFrameV1, u64> for Handler {
    fn event(
        handler: &mut Self,
        _: &ext_image_copy_capture_frame_v1::ExtImageCopyCaptureFrameV1,
        event: ext_image_copy_capture_frame_v1::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use ext_image_copy_capture_frame_v1::{Event, FailureReason};
        handler.shared.update(|state| {
            let Some(frame) = state.frames.get_mut(id) else {
                return;
            };
            match event {
                Event::Transform {
                    transform: WEnum::Value(transform),
                } => frame.transform = Some(transform),
                Event::Ready => frame.outcome = Some(Ok(())),
                Event::Failed { reason } => {
                    frame.outcome = Some(Err(match reason {
                        WEnum::Value(FailureReason::BufferConstraints) => {
                            Failure::BufferConstraints
                        }
                        WEnum::Value(FailureReason::Stopped) => Failure::Stopped,
                        _ => Failure::Unknown,
                    }));
                }
                _ => {}
            }
        });
    }
}

impl Dispatch<zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1, u64> for Handler {
    fn event(
        handler: &mut Self,
        frame: &zwlr_screencopy_frame_v1::ZwlrScreencopyFrameV1,
        event: zwlr_screencopy_frame_v1::Event,
        id: &u64,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        use zwlr_screencopy_frame_v1::{Event, Flags};
        // Before version 3 there is no `buffer_done`: the `buffer` event is all.
        let one_shot = frame.version() < 3;
        handler.shared.update(|state| {
            let Some(state) = state.frames.get_mut(id) else {
                return;
            };
            match event {
                Event::Buffer {
                    format: WEnum::Value(format),
                    width,
                    height,
                    stride,
                } => {
                    state.shm = Some(Spec {
                        format,
                        width,
                        height,
                        stride,
                    });
                    state.described |= one_shot;
                }
                Event::BufferDone => state.described = true,
                Event::Flags {
                    flags: WEnum::Value(flags),
                } => state.y_invert = flags.contains(Flags::YInvert),
                Event::Ready { .. } => state.outcome = Some(Ok(())),
                Event::Failed => state.outcome = Some(Err(Failure::Unknown)),
                _ => {}
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unanswered_power_check_is_asked_again_until_the_compositor_answers() {
        let opened = Instant::now();
        let mut check = PowerCheck::default();
        assert!(!check.due(opened, opened + POWER_WAIT / 2));
        let first = opened + POWER_WAIT;
        assert!(check.due(opened, first));
        check.asked(false, first);
        assert!(!check.due(opened, first + POWER_WAIT / 2));
        let second = first + POWER_WAIT;
        assert!(check.due(opened, second));
        check.asked(true, second);
        assert!(!check.due(opened, second + POWER_WAIT * 10));
    }
}
