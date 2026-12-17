//! The Windows backend's logic that needs no Win32 call: input arithmetic,
//! frame rotation, pointer drawing, error classification and clipboard text.
//! `tests/windows_logic.rs` compiles this file on every OS to run its tests.

use crate::error::ScreenError;
use crate::input::{Action, Button};
use crate::keys::Key;
use crate::types::Frame;

pub const KEYEVENTF_EXTENDEDKEY: u32 = 0x1;
pub const KEYEVENTF_KEYUP: u32 = 0x2;
pub const KEYEVENTF_UNICODE: u32 = 0x4;
pub const KEYEVENTF_SCANCODE: u32 = 0x8;
pub const MOUSEEVENTF_MOVE: u32 = 0x1;
pub const MOUSEEVENTF_LEFTDOWN: u32 = 0x2;
pub const MOUSEEVENTF_LEFTUP: u32 = 0x4;
pub const MOUSEEVENTF_RIGHTDOWN: u32 = 0x8;
pub const MOUSEEVENTF_RIGHTUP: u32 = 0x10;
pub const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x20;
pub const MOUSEEVENTF_MIDDLEUP: u32 = 0x40;
pub const MOUSEEVENTF_XDOWN: u32 = 0x80;
pub const MOUSEEVENTF_XUP: u32 = 0x100;
pub const MOUSEEVENTF_WHEEL: u32 = 0x800;
pub const MOUSEEVENTF_HWHEEL: u32 = 0x1000;
pub const MOUSEEVENTF_VIRTUALDESK: u32 = 0x4000;
pub const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;
pub const XBUTTON1: i32 = 1;
pub const XBUTTON2: i32 = 2;
pub const WHEEL_DELTA: i32 = 120;

/// One `INPUT` for `SendInput`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stroke {
    Key {
        vk: u16,
        scan: u16,
        flags: u32,
    },
    Mouse {
        dx: i32,
        dy: i32,
        data: i32,
        flags: u32,
    },
}

/// A rectangle in virtual-desktop pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// `MOUSEEVENTF_ABSOLUTE` maps 0..=65535 onto the virtual desktop, landing
/// on `origin + value * extent / 65536`. Aim at the middle of the pixel's
/// band so either rounding lands on it.
pub fn absolute(pixel: i32, origin: i32, extent: i32) -> i32 {
    if extent <= 1 {
        return 0;
    }
    let extent = i64::from(extent);
    let offset = (i64::from(pixel) - i64::from(origin)).clamp(0, extent - 1);
    (((2 * offset + 1) * 65536) / (2 * extent)).min(65535) as i32
}

/// A move to virtual-desktop pixel (`x`, `y`).
pub fn move_stroke(x: i32, y: i32, desktop: Area) -> Stroke {
    Stroke::Mouse {
        dx: absolute(x, desktop.x, desktop.width),
        dy: absolute(y, desktop.y, desktop.height),
        data: 0,
        flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    }
}

/// A relative move of no distance: input that wakes the monitors and
/// restarts the idle timer without moving the pointer.
pub fn wake_stroke() -> Stroke {
    Stroke::Mouse {
        dx: 0,
        dy: 0,
        data: 0,
        flags: MOUSEEVENTF_MOVE,
    }
}

/// Windows reads injected buttons as physical ones, so with the buttons
/// swapped for a left hand, the primary button is the right one.
pub fn button_stroke(button: Button, action: Action, swapped: bool) -> Stroke {
    let down = action == Action::Down;
    let pick = |on_down, on_up| if down { on_down } else { on_up };
    let left = pick(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP);
    let right = pick(MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP);
    let x = pick(MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP);
    let (flags, data) = match (button, swapped) {
        (Button::Left, false) | (Button::Right, true) => (left, 0),
        (Button::Right, false) | (Button::Left, true) => (right, 0),
        (Button::Middle, _) => (pick(MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP), 0),
        (Button::Back, _) => (x, XBUTTON1),
        (Button::Forward, _) => (x, XBUTTON2),
    };
    Stroke::Mouse {
        dx: 0,
        dy: 0,
        data,
        flags,
    }
}

/// Notches, positive down and right. A positive wheel value scrolls up.
pub fn scroll_strokes(dx: i32, dy: i32) -> Vec<Stroke> {
    let mut strokes = Vec::with_capacity(2);
    if dy != 0 {
        strokes.push(Stroke::Mouse {
            dx: 0,
            dy: 0,
            data: -dy * WHEEL_DELTA,
            flags: MOUSEEVENTF_WHEEL,
        });
    }
    if dx != 0 {
        strokes.push(Stroke::Mouse {
            dx: 0,
            dy: 0,
            data: dx * WHEEL_DELTA,
            flags: MOUSEEVENTF_HWHEEL,
        });
    }
    strokes
}

/// `None` when Windows has no such key.
pub fn key_stroke(code: Key, action: Action) -> Option<Stroke> {
    let key = code.windows()?;
    let mut flags = if key.extended {
        KEYEVENTF_EXTENDEDKEY
    } else {
        0
    };
    if action == Action::Up {
        flags |= KEYEVENTF_KEYUP;
    }
    let vk = if key.vk == 0 {
        flags |= KEYEVENTF_SCANCODE;
        0
    } else {
        key.vk
    };
    Some(Stroke::Key {
        vk,
        scan: key.scan,
        flags,
    })
}

/// Text as `KEYEVENTF_UNICODE` strokes, one down and up per UTF-16 unit, so
/// characters outside the BMP go in as their surrogate pair. Line breaks and
/// tabs press Enter and Tab: apps act on those keys, not on the characters.
pub fn text_strokes(text: &str) -> Vec<Stroke> {
    let mut strokes = Vec::with_capacity(text.len() * 2);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        let key = match ch {
            '\r' => {
                chars.next_if_eq(&'\n');
                Some(Key::Enter)
            }
            '\n' => Some(Key::Enter),
            '\t' => Some(Key::Tab),
            _ => None,
        };
        match key {
            Some(code) => {
                for action in [Action::Down, Action::Up] {
                    strokes.extend(key_stroke(code, action));
                }
            }
            None => {
                let mut units = [0; 2];
                for &unit in ch.encode_utf16(&mut units).iter() {
                    for up in [0, KEYEVENTF_KEYUP] {
                        strokes.push(Stroke::Key {
                            vk: 0,
                            scan: unit,
                            flags: KEYEVENTF_UNICODE | up,
                        });
                    }
                }
            }
        }
    }
    strokes
}

/// How the duplicated image is turned relative to the desktop
/// (`DXGI_MODE_ROTATION`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rotation {
    Identity,
    Rotate90,
    Rotate180,
    Rotate270,
}

impl Rotation {
    pub fn from_dxgi(value: i32) -> Self {
        match value {
            2 => Self::Rotate90,
            3 => Self::Rotate180,
            4 => Self::Rotate270,
            _ => Self::Identity,
        }
    }

    /// The desktop's size for an image of `width` × `height`.
    pub fn turn(self, width: u32, height: u32) -> (u32, u32) {
        match self {
            Self::Identity | Self::Rotate180 => (width, height),
            Self::Rotate90 | Self::Rotate270 => (height, width),
        }
    }
}

/// Copies a duplicated image (`height` rows of `stride` bytes, 4 bytes a
/// pixel) into `out` upright and without row padding, as DXGI's own sample
/// turns it. Returns the upright size.
pub fn copy_upright(
    image: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    rotation: Rotation,
    out: &mut Vec<u8>,
) -> (u32, u32) {
    let (w, h) = (width as usize, height as usize);
    let (out_width, out_height) = rotation.turn(width, height);
    out.clear();
    if rotation == Rotation::Identity {
        for row in image.chunks(stride).take(h) {
            out.extend_from_slice(&row[..w * 4]);
        }
        return (out_width, out_height);
    }
    out.resize(w * h * 4, 0);
    let out_w = out_width as usize;
    for y in 0..h {
        let row = &image[y * stride..y * stride + w * 4];
        for (x, pixel) in row.as_chunks::<4>().0.iter().enumerate() {
            let (tx, ty) = match rotation {
                Rotation::Rotate90 => (h - 1 - y, x),
                Rotation::Rotate180 => (w - 1 - x, h - 1 - y),
                Rotation::Rotate270 => (y, w - 1 - x),
                Rotation::Identity => unreachable!(),
            };
            let at = (ty * out_w + tx) * 4;
            out[at..at + 4].copy_from_slice(pixel);
        }
    }
    (out_width, out_height)
}

pub const POINTER_MONOCHROME: u32 = 1;
pub const POINTER_COLOR: u32 = 2;
pub const POINTER_MASKED_COLOR: u32 = 4;

/// A pointer image as `GetFramePointerShape` returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PointerShape {
    pub kind: u32,
    pub width: u32,
    /// For monochrome pointers: the AND mask's rows, then the XOR mask's.
    pub height: u32,
    pub pitch: u32,
    pub data: Vec<u8>,
}

/// Draws `shape` with its top-left corner at (`x`, `y`) of a BGR frame,
/// clipped to it. DXGI gives the shape's corner, not its hot spot.
pub fn draw_pointer(frame: &mut Frame, shape: &PointerShape, x: i32, y: i32) {
    let rows = if shape.kind == POINTER_MONOCHROME {
        shape.height / 2
    } else {
        shape.height
    };
    let pitch = shape.pitch as usize;
    for row in 0..rows {
        let ty = i64::from(y) + i64::from(row);
        if ty < 0 || ty >= i64::from(frame.height) {
            continue;
        }
        for col in 0..shape.width {
            let tx = i64::from(x) + i64::from(col);
            if tx < 0 || tx >= i64::from(frame.width) {
                continue;
            }
            let at = ty as usize * frame.stride + tx as usize * 4;
            let Some(pixel) = frame.data.get_mut(at..at + 3) else {
                continue;
            };
            let (row, col) = (row as usize, col as usize);
            match shape.kind {
                POINTER_MONOCHROME => {
                    let bit = |r: usize| {
                        let byte = shape.data.get(r * pitch + col / 8).copied().unwrap_or(0);
                        byte >> (7 - col % 8) & 1 == 1
                    };
                    let and = bit(row);
                    let xor = bit(row + rows as usize);
                    match (and, xor) {
                        (true, false) => {}
                        (true, true) => pixel.iter_mut().for_each(|c| *c = !*c),
                        (false, white) => pixel.fill(if white { 0xFF } else { 0 }),
                    }
                }
                POINTER_COLOR | POINTER_MASKED_COLOR => {
                    let from = row * pitch + col * 4;
                    let Some(source) = shape.data.get(from..from + 4) else {
                        continue;
                    };
                    let alpha = u32::from(source[3]);
                    for (target, &value) in pixel.iter_mut().zip(&source[..3]) {
                        *target = if shape.kind == POINTER_COLOR {
                            let blended =
                                u32::from(value) * alpha + u32::from(*target) * (255 - alpha);
                            ((blended + 127) / 255) as u8
                        } else if alpha == 0xFF {
                            *target ^ value
                        } else {
                            value
                        };
                    }
                }
                _ => return,
            }
        }
    }
}

const E_ACCESSDENIED: u32 = 0x8007_0005;
const E_NOTIMPL: u32 = 0x8000_4001;
const E_NOINTERFACE: u32 = 0x8000_4002;
const DXGI_ERROR_INVALID_CALL: u32 = 0x887A_0001;
const DXGI_ERROR_UNSUPPORTED: u32 = 0x887A_0004;
const DXGI_ERROR_DEVICE_REMOVED: u32 = 0x887A_0005;
const DXGI_ERROR_DEVICE_HUNG: u32 = 0x887A_0006;
const DXGI_ERROR_DEVICE_RESET: u32 = 0x887A_0007;
const DXGI_ERROR_DRIVER_INTERNAL_ERROR: u32 = 0x887A_0020;
const DXGI_ERROR_NOT_CURRENTLY_AVAILABLE: u32 = 0x887A_0022;
const DXGI_ERROR_MODE_CHANGE_IN_PROGRESS: u32 = 0x887A_0025;
const DXGI_ERROR_ACCESS_LOST: u32 = 0x887A_0026;
pub const DXGI_ERROR_WAIT_TIMEOUT: u32 = 0x887A_0027;
const DXGI_ERROR_SESSION_DISCONNECTED: u32 = 0x887A_0028;

/// What a failed Desktop Duplication call means for the capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// Nothing new within the timeout.
    Timeout,
    /// The duplication or the device is gone (mode change, driver reset):
    /// make them again.
    Lost,
    /// The secure desktop is showing.
    Locked,
    /// Duplication cannot run here (RDP, a basic driver, or four apps
    /// duplicating already): capture with GDI.
    Unsupported,
    Disconnected,
    Other,
}

pub fn classify(hresult: i32) -> Failure {
    match hresult as u32 {
        DXGI_ERROR_WAIT_TIMEOUT => Failure::Timeout,
        DXGI_ERROR_ACCESS_LOST
        | DXGI_ERROR_INVALID_CALL
        | DXGI_ERROR_DEVICE_REMOVED
        | DXGI_ERROR_DEVICE_RESET
        | DXGI_ERROR_DEVICE_HUNG
        | DXGI_ERROR_DRIVER_INTERNAL_ERROR
        | DXGI_ERROR_MODE_CHANGE_IN_PROGRESS => Failure::Lost,
        E_ACCESSDENIED => Failure::Locked,
        DXGI_ERROR_UNSUPPORTED | DXGI_ERROR_NOT_CURRENTLY_AVAILABLE | E_NOTIMPL | E_NOINTERFACE => {
            Failure::Unsupported
        }
        DXGI_ERROR_SESSION_DISCONNECTED => Failure::Disconnected,
        _ => Failure::Other,
    }
}

pub const SECURE_DESKTOP: &str = "Windows is showing the secure desktop (the lock screen, a UAC prompt or Ctrl+Alt+Del), which Cogpit cannot see or control; someone at the computer has to dismiss it";
pub const DISCONNECTED: &str =
    "The Windows session is disconnected; Cogpit sees the screen again once someone signs in";

/// The error for a duplication call that failed with `hresult` while doing `what`.
pub fn duplication_error(what: &str, hresult: i32) -> ScreenError {
    match classify(hresult) {
        Failure::Locked => ScreenError::Locked(SECURE_DESKTOP.into()),
        Failure::Disconnected => ScreenError::Unavailable(DISCONNECTED.into()),
        _ => ScreenError::Other(format!(
            "Windows could not {what} (HRESULT {:#010x})",
            hresult as u32
        )),
    }
}

/// Why input and capture cannot reach the desktop that has the keyboard:
/// `input_desktop` is its name, `None` when Windows would not say.
pub fn locked_reason(input_desktop: Option<&str>) -> Option<String> {
    match input_desktop {
        Some(name) if name.eq_ignore_ascii_case("Default") => None,
        None => Some(SECURE_DESKTOP.into()),
        Some(name) if name.eq_ignore_ascii_case("Winlogon") => Some(SECURE_DESKTOP.into()),
        Some(name) => Some(format!(
            "Windows is showing the \"{name}\" desktop instead of yours, which Cogpit cannot see or control"
        )),
    }
}

/// `CF_UNICODETEXT` for `text`: CRLF line breaks, NUL-terminated.
pub fn clipboard_units(text: &str) -> Vec<u16> {
    let mut units = Vec::with_capacity(text.len() + 1);
    let mut previous = 0;
    for unit in text.encode_utf16() {
        if unit == u16::from(b'\n') && previous != u16::from(b'\r') {
            units.push(u16::from(b'\r'));
        }
        units.push(unit);
        previous = unit;
    }
    units.push(0);
    units
}

/// The text in a `CF_UNICODETEXT` buffer, up to its NUL, with LF line breaks.
pub fn clipboard_text(units: &[u16]) -> String {
    let end = units
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end]).replace("\r\n", "\n")
}

/// A UTF-16 buffer up to its first NUL.
pub fn wide_str(units: &[u16]) -> String {
    let end = units
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PixelFormat;

    #[test]
    fn absolute_coordinates_land_on_every_pixel() {
        for (origin, extent) in [(0, 1920), (-1920, 5760), (-2560, 7040), (0, 7), (100, 3)] {
            for pixel in origin..origin + extent {
                let value = absolute(pixel, origin, extent);
                assert!((0..=65535).contains(&value));
                // Both mappings Windows is documented with land on the pixel.
                let by_65536 = origin + (i64::from(value) * i64::from(extent) / 65536) as i32;
                let by_65535 = origin + (i64::from(value) * i64::from(extent) / 65535) as i32;
                assert_eq!(by_65536, pixel, "{origin}+{extent}: {pixel} -> {value}");
                assert_eq!(by_65535, pixel, "{origin}+{extent}: {pixel} -> {value}");
            }
        }
        assert_eq!(absolute(-5000, 0, 1920), absolute(0, 0, 1920));
        assert_eq!(absolute(5000, 0, 1920), absolute(1919, 0, 1920));
        assert_eq!(absolute(3, 0, 1), 0);
    }

    #[test]
    fn waking_is_a_relative_move_of_no_distance() {
        assert_eq!(
            wake_stroke(),
            Stroke::Mouse {
                dx: 0,
                dy: 0,
                data: 0,
                flags: MOUSEEVENTF_MOVE,
            }
        );
    }

    #[test]
    fn a_move_is_absolute_over_the_virtual_desktop() {
        let desktop = Area {
            x: -1920,
            y: -200,
            width: 4480,
            height: 1640,
        };
        let Stroke::Mouse { dx, dy, flags, .. } = move_stroke(-1920, -200, desktop) else {
            panic!("not a mouse stroke");
        };
        assert_eq!((dx, dy), (7, 19));
        assert_eq!(
            flags,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
        );
    }

    #[test]
    fn buttons_follow_the_primary_button_setting() {
        let flags = |button, action, swapped| match button_stroke(button, action, swapped) {
            Stroke::Mouse { flags, data, .. } => (flags, data),
            Stroke::Key { .. } => panic!("not a mouse stroke"),
        };
        assert_eq!(
            flags(Button::Left, Action::Down, false),
            (MOUSEEVENTF_LEFTDOWN, 0)
        );
        assert_eq!(
            flags(Button::Left, Action::Down, true),
            (MOUSEEVENTF_RIGHTDOWN, 0)
        );
        assert_eq!(
            flags(Button::Right, Action::Up, true),
            (MOUSEEVENTF_LEFTUP, 0)
        );
        assert_eq!(
            flags(Button::Middle, Action::Up, false),
            (MOUSEEVENTF_MIDDLEUP, 0)
        );
        assert_eq!(
            flags(Button::Back, Action::Down, true),
            (MOUSEEVENTF_XDOWN, XBUTTON1)
        );
        assert_eq!(
            flags(Button::Forward, Action::Up, false),
            (MOUSEEVENTF_XUP, XBUTTON2)
        );
    }

    #[test]
    fn scrolling_down_is_a_negative_wheel() {
        let wheel = |data, flags| Stroke::Mouse {
            dx: 0,
            dy: 0,
            data,
            flags,
        };
        assert_eq!(scroll_strokes(0, 3), vec![wheel(-360, MOUSEEVENTF_WHEEL)]);
        assert_eq!(
            scroll_strokes(-2, -1),
            vec![
                wheel(120, MOUSEEVENTF_WHEEL),
                wheel(-240, MOUSEEVENTF_HWHEEL)
            ]
        );
        assert!(scroll_strokes(0, 0).is_empty());
    }

    #[test]
    fn keys_go_by_scan_code_or_virtual_key() {
        assert_eq!(
            key_stroke(Key::KeyA, Action::Down),
            Some(Stroke::Key {
                vk: 0,
                scan: 0x1E,
                flags: KEYEVENTF_SCANCODE
            })
        );
        assert_eq!(
            key_stroke(Key::ArrowLeft, Action::Up),
            Some(Stroke::Key {
                vk: 0,
                scan: 0x4B,
                flags: KEYEVENTF_SCANCODE | KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP
            })
        );
        assert_eq!(
            key_stroke(Key::AudioVolumeUp, Action::Down),
            Some(Stroke::Key {
                vk: 0xAF,
                scan: 0x30,
                flags: KEYEVENTF_EXTENDEDKEY
            })
        );
        assert_eq!(key_stroke(Key::Undo, Action::Down), None);
    }

    #[test]
    fn text_is_unicode_units_with_surrogate_pairs() {
        let unit = |scan, up| Stroke::Key {
            vk: 0,
            scan,
            flags: KEYEVENTF_UNICODE | if up { KEYEVENTF_KEYUP } else { 0 },
        };
        assert_eq!(
            text_strokes("é😀"),
            vec![
                unit(0xE9, false),
                unit(0xE9, true),
                unit(0xD83D, false),
                unit(0xD83D, true),
                unit(0xDE00, false),
                unit(0xDE00, true),
            ]
        );
    }

    #[test]
    fn line_breaks_and_tabs_press_their_keys() {
        let enter = [
            key_stroke(Key::Enter, Action::Down).unwrap(),
            key_stroke(Key::Enter, Action::Up).unwrap(),
        ];
        let strokes = text_strokes("a\r\nb\nc\rd\t");
        let keys: Vec<_> = strokes
            .iter()
            .filter(|stroke| matches!(stroke, Stroke::Key { flags, .. } if flags & KEYEVENTF_UNICODE == 0))
            .copied()
            .collect();
        assert_eq!(keys.len(), 8);
        assert_eq!(keys[..2], enter);
        assert_eq!(keys[4..6], enter);
        assert_eq!(keys[6], key_stroke(Key::Tab, Action::Down).unwrap());
        assert_eq!(strokes.len(), 4 * 2 + 8);
    }

    fn numbered(width: u32, height: u32, stride: usize) -> Vec<u8> {
        let mut image = vec![0xEE; stride * height as usize];
        for y in 0..height as usize {
            for x in 0..width as usize {
                let at = y * stride + x * 4;
                image[at..at + 4].copy_from_slice(&[x as u8, y as u8, 0, 0xFF]);
            }
        }
        image
    }

    fn pixel(image: &[u8], width: u32, x: u32, y: u32) -> (u8, u8) {
        let at = (y * width + x) as usize * 4;
        (image[at], image[at + 1])
    }

    #[test]
    fn identity_drops_row_padding() {
        let image = numbered(3, 2, 16);
        let mut out = Vec::new();
        assert_eq!(
            copy_upright(&image, 3, 2, 16, Rotation::Identity, &mut out),
            (3, 2)
        );
        assert_eq!(out.len(), 3 * 2 * 4);
        assert_eq!(pixel(&out, 3, 2, 1), (2, 1));
    }

    #[test]
    fn rotations_turn_the_image_upright() {
        // A 4x2 image; (x, y) is stored in each pixel.
        let image = numbered(4, 2, 20);
        let mut out = Vec::new();
        assert_eq!(
            copy_upright(&image, 4, 2, 20, Rotation::Rotate90, &mut out),
            (2, 4)
        );
        // The image's top row becomes the right column, top down.
        assert_eq!(pixel(&out, 2, 1, 0), (0, 0));
        assert_eq!(pixel(&out, 2, 1, 3), (3, 0));
        assert_eq!(pixel(&out, 2, 0, 0), (0, 1));
        assert_eq!(
            copy_upright(&image, 4, 2, 20, Rotation::Rotate180, &mut out),
            (4, 2)
        );
        assert_eq!(pixel(&out, 4, 0, 0), (3, 1));
        assert_eq!(pixel(&out, 4, 3, 1), (0, 0));
        assert_eq!(
            copy_upright(&image, 4, 2, 20, Rotation::Rotate270, &mut out),
            (2, 4)
        );
        // The image's top row becomes the left column, bottom up.
        assert_eq!(pixel(&out, 2, 0, 3), (0, 0));
        assert_eq!(pixel(&out, 2, 0, 0), (3, 0));
        assert_eq!(pixel(&out, 2, 1, 3), (0, 1));
    }

    #[test]
    fn a_quarter_turn_and_three_quarters_undo_each_other() {
        let image = numbered(5, 3, 20);
        let (mut once, mut back) = (Vec::new(), Vec::new());
        let (w, h) = copy_upright(&image, 5, 3, 20, Rotation::Rotate90, &mut once);
        let size = copy_upright(&once, w, h, w as usize * 4, Rotation::Rotate270, &mut back);
        assert_eq!(size, (5, 3));
        let mut straight = Vec::new();
        copy_upright(&image, 5, 3, 20, Rotation::Identity, &mut straight);
        assert_eq!(back, straight);
        assert_eq!(Rotation::from_dxgi(2), Rotation::Rotate90);
        assert_eq!(Rotation::from_dxgi(0), Rotation::Identity);
        assert_eq!(Rotation::from_dxgi(4), Rotation::Rotate270);
    }

    fn grey(width: u32, height: u32) -> Frame {
        Frame {
            width,
            height,
            stride: width as usize * 4 + 8,
            format: PixelFormat::Bgrx8,
            data: vec![0x80; (width as usize * 4 + 8) * height as usize],
        }
    }

    fn bgr(frame: &Frame, x: u32, y: u32) -> [u8; 3] {
        let at = y as usize * frame.stride + x as usize * 4;
        [frame.data[at], frame.data[at + 1], frame.data[at + 2]]
    }

    #[test]
    fn a_monochrome_pointer_masks_and_inverts() {
        // 4 pixels wide, 1 row: AND 0b1100, XOR 0b0101.
        // Pixels: transparent, inverted, black, white.
        let shape = PointerShape {
            kind: POINTER_MONOCHROME,
            width: 4,
            height: 2,
            pitch: 4,
            data: vec![0b1100_0000, 0, 0, 0, 0b0101_0000, 0, 0, 0],
        };
        let mut frame = grey(6, 2);
        draw_pointer(&mut frame, &shape, 1, 1);
        assert_eq!(bgr(&frame, 1, 1), [0x80; 3]);
        assert_eq!(bgr(&frame, 2, 1), [0x7F; 3]);
        assert_eq!(bgr(&frame, 3, 1), [0; 3]);
        assert_eq!(bgr(&frame, 4, 1), [0xFF; 3]);
        assert_eq!(bgr(&frame, 4, 0), [0x80; 3]);
    }

    #[test]
    fn a_colour_pointer_blends_by_alpha() {
        let shape = PointerShape {
            kind: POINTER_COLOR,
            width: 3,
            height: 1,
            pitch: 12,
            data: vec![0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0, 0x80],
        };
        let mut frame = grey(3, 1);
        draw_pointer(&mut frame, &shape, 0, 0);
        assert_eq!(bgr(&frame, 0, 0), [0, 0, 0xFF]);
        assert_eq!(bgr(&frame, 1, 0), [0x80; 3]);
        assert_eq!(bgr(&frame, 2, 0), [0x40; 3]);
    }

    #[test]
    fn a_masked_colour_pointer_copies_or_xors() {
        let shape = PointerShape {
            kind: POINTER_MASKED_COLOR,
            width: 2,
            height: 1,
            pitch: 8,
            data: vec![0x10, 0x20, 0x30, 0, 0xFF, 0xFF, 0xFF, 0xFF],
        };
        let mut frame = grey(2, 1);
        draw_pointer(&mut frame, &shape, 0, 0);
        assert_eq!(bgr(&frame, 0, 0), [0x10, 0x20, 0x30]);
        assert_eq!(bgr(&frame, 1, 0), [0x7F; 3]);
    }

    #[test]
    fn a_pointer_past_the_edges_is_clipped() {
        let shape = PointerShape {
            kind: POINTER_COLOR,
            width: 4,
            height: 4,
            pitch: 16,
            data: vec![0xFF; 64],
        };
        let mut frame = grey(3, 3);
        draw_pointer(&mut frame, &shape, -2, -2);
        assert_eq!(bgr(&frame, 1, 1), [0xFF; 3]);
        assert_eq!(bgr(&frame, 2, 2), [0x80; 3]);
        draw_pointer(&mut frame, &shape, 2, 2);
        assert_eq!(bgr(&frame, 2, 2), [0xFF; 3]);
        // Padding after the last pixel of a row stays untouched.
        assert_eq!(frame.data[3 * 4..3 * 4 + 8], [0x80; 8]);
        // A short shape buffer draws what it has.
        let short = PointerShape {
            data: vec![0xFF; 10],
            ..shape
        };
        draw_pointer(&mut grey(3, 3), &short, 0, 0);
    }

    #[test]
    fn duplication_failures_are_classified() {
        let hr = |value: u32| value as i32;
        assert_eq!(classify(hr(0x887A_0027)), Failure::Timeout);
        assert_eq!(classify(hr(0x887A_0026)), Failure::Lost);
        assert_eq!(classify(hr(0x887A_0005)), Failure::Lost);
        assert_eq!(classify(hr(0x8007_0005)), Failure::Locked);
        assert_eq!(classify(hr(0x887A_0004)), Failure::Unsupported);
        assert_eq!(classify(hr(0x887A_0022)), Failure::Unsupported);
        assert_eq!(classify(hr(0x887A_0028)), Failure::Disconnected);
        assert_eq!(classify(hr(0x8007_000E)), Failure::Other);
        assert!(matches!(
            duplication_error("duplicate", hr(0x8007_0005)),
            ScreenError::Locked(_)
        ));
        assert!(matches!(
            duplication_error("duplicate", hr(0x887A_0028)),
            ScreenError::Unavailable(_)
        ));
        let ScreenError::Other(message) = duplication_error("copy the frame", hr(0x8007_000E))
        else {
            panic!("not Other");
        };
        assert_eq!(
            message,
            "Windows could not copy the frame (HRESULT 0x8007000e)"
        );
    }

    #[test]
    fn only_the_default_desktop_is_reachable() {
        assert_eq!(locked_reason(Some("Default")), None);
        assert_eq!(locked_reason(Some("default")), None);
        assert_eq!(locked_reason(None).as_deref(), Some(SECURE_DESKTOP));
        assert_eq!(
            locked_reason(Some("Winlogon")).as_deref(),
            Some(SECURE_DESKTOP)
        );
        assert!(
            locked_reason(Some("Screen-saver"))
                .unwrap()
                .contains("\"Screen-saver\"")
        );
    }

    #[test]
    fn clipboard_text_uses_crlf_on_windows_and_lf_here() {
        let units = clipboard_units("a\nb\r\nc ✓😀");
        assert_eq!(*units.last().unwrap(), 0);
        assert_eq!(
            String::from_utf16(&units[..units.len() - 1]).unwrap(),
            "a\r\nb\r\nc ✓😀"
        );
        assert_eq!(clipboard_text(&units), "a\nb\nc ✓😀");
        assert_eq!(clipboard_text(&[0x68, 0x69]), "hi");
        assert_eq!(clipboard_text(&[0]), "");
        assert_eq!(wide_str(&[0x5C, 0x5C, 0, 0x41]), "\\\\");
    }
}
