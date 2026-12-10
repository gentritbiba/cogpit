//! GDI capture: `BitBlt` from the screen, for sessions where Desktop
//! Duplication does not run (some RDP sessions, basic display drivers).

use std::mem::size_of;
use std::ptr::null_mut;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HBITMAP, HDC, HGDIOBJ, ReleaseDC,
    SRCCOPY, SelectObject,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, ICONINFO,
};

use super::logic::Area;
use super::{displays, input};
use crate::backend::Capture;
use crate::error::ScreenError;
use crate::pipeline::ChangeFilter;
use crate::types::{Frame, PixelFormat};

/// GDI cannot tell when the screen changed, so it grabs at most this often.
const INTERVAL: Duration = Duration::from_millis(50);

pub struct GdiCapture {
    display: String,
    cursor: bool,
    filter: ChangeFilter,
    grabbed: Option<Instant>,
}

impl GdiCapture {
    pub fn new(display: &str, cursor: bool) -> Self {
        Self {
            display: display.into(),
            cursor,
            filter: ChangeFilter::default(),
            grabbed: None,
        }
    }
}

impl Capture for GdiCapture {
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, ScreenError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(grabbed) = self.grabbed {
                let next = grabbed + INTERVAL;
                if next > deadline {
                    std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
                    return Ok(None);
                }
                std::thread::sleep(next.saturating_duration_since(Instant::now()));
            }
            input::reachable()?;
            let area = displays::find(&self.display)?.area;
            let frame = grab(area, self.cursor)?;
            self.grabbed = Some(Instant::now());
            if self.filter.changed(&frame) {
                return Ok(Some(frame));
            }
        }
    }
}

/// The GDI objects of one grab, released in reverse when dropped.
struct Canvas {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *const u8,
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            if !self.previous.is_null() {
                SelectObject(self.memory, self.previous);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.memory.is_null() {
                DeleteDC(self.memory);
            }
            ReleaseDC(null_mut(), self.screen);
        }
    }
}

/// `area` of the virtual desktop as a BGRx frame, with the pointer drawn in
/// when `cursor` is set.
pub fn grab(area: Area, cursor: bool) -> Result<Frame, ScreenError> {
    let failed = |what: &str| {
        let error = unsafe { GetLastError() };
        ScreenError::Other(format!("Windows could not {what} (error {error})"))
    };
    let (width, height) = (area.width, area.height);
    if width <= 0 || height <= 0 {
        return Err(ScreenError::Other(format!(
            "the display is {width}x{height} pixels"
        )));
    }
    let screen = unsafe { GetDC(null_mut()) };
    if screen.is_null() {
        return Err(failed("open the screen"));
    }
    let mut canvas = Canvas {
        screen,
        memory: unsafe { CreateCompatibleDC(screen) },
        bitmap: null_mut(),
        previous: null_mut(),
        bits: std::ptr::null(),
    };
    if canvas.memory.is_null() {
        return Err(failed("create a drawing context"));
    }
    let mut info: BITMAPINFO = unsafe { std::mem::zeroed() };
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        ..Default::default()
    };
    let mut bits = null_mut();
    canvas.bitmap =
        unsafe { CreateDIBSection(screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0) };
    if canvas.bitmap.is_null() || bits.is_null() {
        return Err(failed("allocate the frame"));
    }
    canvas.bits = bits.cast();
    canvas.previous = unsafe { SelectObject(canvas.memory, canvas.bitmap) };
    let copied = unsafe {
        BitBlt(
            canvas.memory,
            0,
            0,
            width,
            height,
            screen,
            area.x,
            area.y,
            SRCCOPY | CAPTUREBLT,
        )
    };
    if copied == 0 {
        return Err(failed("copy the screen"));
    }
    if cursor {
        draw_cursor(canvas.memory, area);
    }
    let size = width as usize * height as usize * 4;
    let data = unsafe {
        GdiFlush();
        std::slice::from_raw_parts(canvas.bits, size).to_vec()
    };
    Ok(Frame {
        width: width as u32,
        height: height as u32,
        stride: width as usize * 4,
        format: PixelFormat::Bgrx8,
        data,
    })
}

fn draw_cursor(memory: HDC, area: Area) {
    let mut info = CURSORINFO {
        cbSize: size_of::<CURSORINFO>() as u32,
        ..unsafe { std::mem::zeroed() }
    };
    if unsafe { GetCursorInfo(&mut info) } == 0 || info.flags & CURSOR_SHOWING == 0 {
        return;
    }
    let mut icon: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(info.hCursor, &mut icon) } == 0 {
        return;
    }
    // GetIconInfo hands over copies of the cursor's bitmaps.
    unsafe {
        if !icon.hbmMask.is_null() {
            DeleteObject(icon.hbmMask);
        }
        if !icon.hbmColor.is_null() {
            DeleteObject(icon.hbmColor);
        }
        DrawIconEx(
            memory,
            info.ptScreenPos.x - icon.xHotspot as i32 - area.x,
            info.ptScreenPos.y - icon.yHotspot as i32 - area.y,
            info.hCursor,
            0,
            0,
            0,
            null_mut(),
            DI_NORMAL,
        );
    }
}
