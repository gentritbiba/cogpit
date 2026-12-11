//! One monitor's capture, on its own X connection: MIT-SHM `GetImage` into
//! a memfd both sides map (plain `GetImage` when the server cannot), DAMAGE
//! to wake only when the screen changed, and the XFixes cursor drawn in.

use std::ffi::c_void;
use std::ptr::NonNull;
use std::time::{Duration, Instant};

use super::connect::XConnection;
use x11rb::connection::{Connection, RequestConnection};
use x11rb::errors::ReplyError;
use x11rb::protocol::Event;
use x11rb::protocol::damage::{ConnectionExt as _, ReportLevel};
use x11rb::protocol::shm::ConnectionExt as _;
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat, Window};
use x11rb::protocol::{damage, shm, xfixes};

use super::super::session::X11Display;
use super::{Rect, connect, lost, monitors, refused};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::pipeline::ChangeFilter;
use crate::types::{Frame, PixelFormat};

/// How often to look for damage and pointer moves.
const TICK: Duration = Duration::from_millis(16);
/// How often to grab when the server has no DAMAGE to say when to.
const POLL_TICK: Duration = Duration::from_millis(50);
const GEOMETRY_EVERY: Duration = Duration::from_secs(2);
/// How far past its timeout a frame read that started in time may run.
const GRAB_SLACK: Duration = Duration::from_secs(1);

/// A shared memory mapping, unmapped on drop.
struct Mapping {
    ptr: NonNull<c_void>,
    len: usize,
}

// SAFETY: the mapping is owned by one capture and only read through `bytes`.
unsafe impl Send for Mapping {}

impl Mapping {
    fn bytes(&self) -> &[u8] {
        // SAFETY: `ptr` maps `len` readable bytes for as long as `self` lives.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr().cast::<u8>(), self.len) }
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: unmaps exactly the region `mmap` returned, once.
        let _ = unsafe { rustix::mm::munmap(self.ptr.as_ptr(), self.len) };
    }
}

struct Shm {
    segment: shm::Seg,
    mapping: Mapping,
}

/// A memfd mapped here and attached to the server as `segment`.
fn attach(connection: &XConnection, len: usize) -> Option<Shm> {
    let fd = rustix::fs::memfd_create("cogpit-screen", rustix::fs::MemfdFlags::CLOEXEC).ok()?;
    rustix::fs::ftruncate(&fd, len as u64).ok()?;
    // SAFETY: a fresh shared mapping of a memfd we just sized to `len`.
    let ptr = unsafe {
        rustix::mm::mmap(
            std::ptr::null_mut(),
            len,
            rustix::mm::ProtFlags::READ | rustix::mm::ProtFlags::WRITE,
            rustix::mm::MapFlags::SHARED,
            &fd,
            0,
        )
    }
    .ok()?;
    let mapping = Mapping {
        ptr: NonNull::new(ptr)?,
        len,
    };
    let segment = connection.generate_id().ok()?;
    connection
        .shm_attach_fd(segment, fd, false)
        .ok()?
        .check()
        .ok()?;
    Some(Shm { segment, mapping })
}

/// The pointer image, placed in root coordinates, premultiplied ARGB.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Cursor {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u32>,
}

/// Draws `cursor` over `frame`, whose top left is `origin` in root coordinates.
pub(super) fn composite(frame: &mut Frame, cursor: &Cursor, origin: (i32, i32)) {
    let bgr = frame.format.is_bgr();
    for row in 0..cursor.height as i32 {
        let y = cursor.top + row - origin.1;
        if y < 0 || y >= frame.height as i32 {
            continue;
        }
        for column in 0..cursor.width as i32 {
            let x = cursor.left + column - origin.0;
            if x < 0 || x >= frame.width as i32 {
                continue;
            }
            let argb = cursor.pixels[(row * cursor.width as i32 + column) as usize];
            let alpha = argb >> 24;
            if alpha == 0 {
                continue;
            }
            let [red, green, blue] = [(argb >> 16) & 0xff, (argb >> 8) & 0xff, argb & 0xff];
            let at = y as usize * frame.stride + x as usize * 4;
            let pixel = &mut frame.data[at..at + 3];
            let source = if bgr {
                [blue, green, red]
            } else {
                [red, green, blue]
            };
            for (channel, value) in pixel.iter_mut().zip(source) {
                let below = u32::from(*channel) * (255 - alpha) / 255;
                *channel = (value + below).min(255) as u8;
            }
        }
    }
}

pub(super) struct X11Capture {
    connection: XConnection,
    root: Window,
    display: String,
    rect: Rect,
    format: PixelFormat,
    shm: Option<Shm>,
    damage: Option<damage::Damage>,
    cursor: bool,
    last_pointer: Option<(i16, i16, u32)>,
    pointer: Option<Cursor>,
    dirty: bool,
    filter: ChangeFilter,
    geometry_checked: Instant,
}

impl X11Capture {
    pub fn open(
        target: &X11Display,
        display: &str,
        format: PixelFormat,
        cursor: bool,
    ) -> Result<Self, ScreenError> {
        let (connection, screen) = connect::connect(target).map_err(ScreenError::Unavailable)?;
        let root = connection.setup().roots[screen].root;
        let rect = Rect::of(&monitors(&connection, root)?, display)?;
        let has = |name| {
            connection
                .extension_information(name)
                .ok()
                .flatten()
                .is_some()
        };
        let damage = if has(damage::X11_EXTENSION_NAME)
            && connection
                .damage_query_version(1, 1)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .is_some()
        {
            let id = connection.generate_id().map_err(lost)?;
            connection
                .damage_create(id, root, ReportLevel::NON_EMPTY)
                .map_err(lost)?;
            Some(id)
        } else {
            None
        };
        let cursor = cursor
            && has(xfixes::X11_EXTENSION_NAME)
            && connection
                .xfixes_query_version(4, 0)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .is_some();
        let shm_available = has(shm::X11_EXTENSION_NAME);
        let mut capture = Self {
            connection,
            root,
            display: display.into(),
            rect,
            format,
            shm: None,
            damage,
            cursor,
            last_pointer: None,
            pointer: None,
            dirty: true,
            filter: ChangeFilter::default(),
            geometry_checked: Instant::now(),
        };
        capture.shm = capture.attach_shm(shm_available);
        Ok(capture)
    }

    fn attach_shm(&self, available: bool) -> Option<Shm> {
        let version = self
            .connection
            .shm_query_version()
            .ok()?
            .reply()
            .ok()
            .filter(|_| available)?;
        // Passing a memfd needs MIT-SHM 1.2.
        if (version.major_version, version.minor_version) < (1, 2) {
            return None;
        }
        attach(&self.connection, self.rect.bytes())
    }

    fn drop_shm(&mut self) {
        if let Some(shm) = self.shm.take() {
            let _ = self.connection.shm_detach(shm.segment);
        }
    }

    fn drain_events(&mut self) -> Result<(), ScreenError> {
        while let Some(event) = self.connection.poll_for_event().map_err(lost)? {
            if let (Event::DamageNotify(notify), Some(damage)) = (event, self.damage) {
                if notify.damage == damage {
                    self.dirty = true;
                }
                self.connection
                    .damage_subtract(damage, x11rb::NONE, x11rb::NONE)
                    .map_err(lost)?;
            }
        }
        Ok(())
    }

    fn check_pointer(&mut self) -> Result<(), ScreenError> {
        if !self.cursor {
            return Ok(());
        }
        let image = self
            .connection
            .xfixes_get_cursor_image()
            .map_err(lost)?
            .reply()
            .map_err(refused)?;
        let seen = (image.x, image.y, image.cursor_serial);
        if self.last_pointer != Some(seen) {
            self.last_pointer = Some(seen);
            self.dirty = true;
            self.pointer = Some(Cursor {
                left: i32::from(image.x) - i32::from(image.xhot),
                top: i32::from(image.y) - i32::from(image.yhot),
                width: u32::from(image.width),
                height: u32::from(image.height),
                pixels: image.cursor_image,
            });
        }
        Ok(())
    }

    /// Follows the monitor when the layout changes.
    fn check_geometry(&mut self) -> Result<(), ScreenError> {
        if self.geometry_checked.elapsed() < GEOMETRY_EVERY {
            return Ok(());
        }
        self.follow_geometry()
    }

    fn follow_geometry(&mut self) -> Result<(), ScreenError> {
        self.geometry_checked = Instant::now();
        let rect = Rect::of(&monitors(&self.connection, self.root)?, &self.display)?;
        if rect != self.rect {
            let resized = rect.bytes() != self.rect.bytes();
            self.rect = rect;
            self.dirty = true;
            if resized && self.shm.is_some() {
                self.drop_shm();
                self.shm = self.attach_shm(true);
            }
        }
        Ok(())
    }

    /// The monitor's pixels, or `None` when the server refused to read them.
    fn read_pixels(&self) -> Result<Option<Vec<u8>>, ScreenError> {
        let Rect {
            x,
            y,
            width,
            height,
        } = self.rect;
        let format: u8 = ImageFormat::Z_PIXMAP.into();
        let read = match &self.shm {
            Some(shm) => self
                .connection
                .shm_get_image(self.root, x, y, width, height, !0, format, shm.segment, 0)
                .map_err(lost)?
                .reply()
                .map(|_| shm.mapping.bytes()[..self.rect.bytes()].to_vec()),
            None => self
                .connection
                .get_image(ImageFormat::Z_PIXMAP, self.root, x, y, width, height, !0)
                .map_err(lost)?
                .reply()
                .map(|reply| reply.data),
        };
        match read {
            Ok(data) => Ok(Some(data)),
            Err(ReplyError::X11Error(error)) => {
                tracing::debug!(?error, shm = self.shm.is_some(), "X refused GetImage");
                Ok(None)
            }
            Err(error) => Err(refused(error)),
        }
    }

    fn grab(&mut self) -> Result<Frame, ScreenError> {
        let mut data = self.read_pixels()?;
        if data.is_none() {
            // The layout may have changed since it was last read.
            self.follow_geometry()?;
            data = self.read_pixels()?;
        }
        if data.is_none() && self.shm.is_some() {
            // The server cannot use the segment: plain GetImage from now on.
            self.drop_shm();
            data = self.read_pixels()?;
        }
        let data = data.ok_or_else(|| {
            ScreenError::Other(format!("The X server refused to read {}", self.display))
        })?;
        let Rect {
            x,
            y,
            width,
            height,
        } = self.rect;
        let mut frame = Frame {
            width: u32::from(width),
            height: u32::from(height),
            stride: usize::from(width) * 4,
            format: self.format,
            data,
        };
        frame.validate()?;
        if let Some(pointer) = &self.pointer {
            composite(&mut frame, pointer, (i32::from(x), i32::from(y)));
        }
        Ok(frame)
    }
}

impl Capture for X11Capture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        connect::within(timeout + GRAB_SLACK, || self.wait_for_change(timeout))
    }
}

impl X11Capture {
    fn wait_for_change(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let deadline = Instant::now() + timeout;
        let tick = if self.damage.is_some() {
            TICK
        } else {
            POLL_TICK
        };
        loop {
            self.drain_events()?;
            self.check_pointer()?;
            self.check_geometry()?;
            if self.dirty || self.damage.is_none() {
                self.dirty = false;
                let frame = self.grab()?;
                if self.filter.changed(&frame) {
                    return Ok(Some(frame));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            std::thread::sleep(tick.min(deadline - now));
        }
    }
}

impl Drop for X11Capture {
    fn drop(&mut self) {
        self.drop_shm();
        if let Some(damage) = self.damage {
            let _ = self.connection.damage_destroy(damage);
        }
        let _ = self.connection.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(width: u32, height: u32) -> Frame {
        Frame {
            width,
            height,
            stride: width as usize * 4,
            format: PixelFormat::Bgrx8,
            data: vec![100; width as usize * height as usize * 4],
        }
    }

    #[test]
    fn the_cursor_is_blended_where_it_lies_and_clipped_at_the_edges() {
        let mut target = frame(4, 3);
        // A 2x2 cursor: opaque red, half-transparent white, transparent, opaque blue.
        let cursor = Cursor {
            left: 10,
            top: 20,
            width: 2,
            height: 2,
            pixels: vec![0xffff_0000, 0x8080_8080, 0, 0xff00_00ff],
        };
        // The frame's origin puts the cursor's top left at frame pixel (3, 1).
        composite(&mut target, &cursor, (7, 19));
        let at = |x: usize, y: usize| target.data[(y * 4 + x) * 4..(y * 4 + x) * 4 + 3].to_vec();
        assert_eq!(at(3, 1), vec![0, 0, 255]); // red, written as BGR
        assert_eq!(at(3, 2), vec![100, 100, 100]); // transparent leaves it
        // The cursor's right column falls outside the frame and is dropped.
        assert_eq!(at(2, 1), vec![100, 100, 100]);

        let mut half = frame(1, 1);
        let white = Cursor {
            left: 0,
            top: 0,
            width: 1,
            height: 1,
            pixels: vec![0x8080_8080],
        };
        composite(&mut half, &white, (0, 0));
        // 128 + 100 * (255 - 128) / 255 = 177
        assert_eq!(half.data[..3], [177, 177, 177]);
    }
}
