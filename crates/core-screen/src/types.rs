//! The values a backend hands the crate: displays, frames, status.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};

use crate::error::ScreenError;

/// Byte order of a frame's pixels. The `x` formats carry an unused fourth byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelFormat {
    Bgra8,
    Rgba8,
    Bgrx8,
    Rgbx8,
}

impl PixelFormat {
    pub fn is_bgr(self) -> bool {
        matches!(self, Self::Bgra8 | Self::Bgrx8)
    }
}

/// One captured image of a display: `height` rows of `stride` bytes, four
/// bytes a pixel.
#[derive(Debug, Clone)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub format: PixelFormat,
    pub data: Vec<u8>,
}

impl Frame {
    pub fn row_bytes(&self) -> usize {
        self.width as usize * 4
    }

    pub fn validate(&self) -> Result<(), ScreenError> {
        let row = self.row_bytes();
        let needed = match self.height {
            0 => 0,
            rows => self.stride * (rows as usize - 1) + row,
        };
        if self.width == 0 || self.height == 0 || self.stride < row || self.data.len() < needed {
            return Err(ScreenError::Other(format!(
                "the backend returned a malformed frame ({}x{}, stride {}, {} bytes)",
                self.width,
                self.height,
                self.stride,
                self.data.len()
            )));
        }
        Ok(())
    }

    /// The pixels with no row padding. Call [`Frame::validate`] first.
    pub fn packed(&self) -> Cow<'_, [u8]> {
        let row = self.row_bytes();
        let size = row * self.height as usize;
        if self.stride == row {
            return Cow::Borrowed(&self.data[..size]);
        }
        let mut packed = Vec::with_capacity(size);
        for line in self.data.chunks(self.stride).take(self.height as usize) {
            packed.extend_from_slice(&line[..row]);
        }
        Cow::Owned(packed)
    }

    /// The pixel at (`x`, `y`) as `[r, g, b]`.
    pub fn rgb_at(&self, x: u32, y: u32) -> [u8; 3] {
        let at = y as usize * self.stride + x as usize * 4;
        let pixel = &self.data[at..at + 4];
        if self.format.is_bgr() {
            [pixel[2], pixel[1], pixel[0]]
        } else {
            [pixel[0], pixel[1], pixel[2]]
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CaptureOptions {
    /// Draw the pointer into frames where the platform can.
    pub cursor: bool,
}

/// One display. `width`/`height` are the pixel size of its captured frames;
/// `x`/`y` its position in the platform's desktop space.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplayInfo {
    /// Stable per backend: connector name, `CGDirectDisplayID`, device name.
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub primary: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionKind {
    Capture,
    Input,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionState {
    Granted,
    Denied,
    /// Not decided yet: asking (`POST /permissions`) shows the OS prompt.
    Prompt,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendStatus {
    pub available: bool,
    /// Why it is unavailable or a permission is missing, in words a person can act on.
    pub reason: Option<String>,
    pub capture: PermissionState,
    pub input: PermissionState,
    pub clipboard: bool,
}

impl BackendStatus {
    /// Available, with capture and input granted.
    pub fn ready(clipboard: bool) -> Self {
        Self {
            available: true,
            reason: None,
            capture: PermissionState::Granted,
            input: PermissionState::Granted,
            clipboard,
        }
    }

    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            available: false,
            reason: Some(reason.into()),
            capture: PermissionState::Unsupported,
            input: PermissionState::Unsupported,
            clipboard: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(width: u32, height: u32, stride: usize) -> Frame {
        Frame {
            width,
            height,
            stride,
            format: PixelFormat::Bgra8,
            data: (0..stride * height as usize).map(|i| i as u8).collect(),
        }
    }

    #[test]
    fn packing_drops_row_padding() {
        let padded = frame(2, 2, 12);
        padded.validate().unwrap();
        assert_eq!(
            padded.packed().as_ref(),
            &[0, 1, 2, 3, 4, 5, 6, 7, 12, 13, 14, 15, 16, 17, 18, 19]
        );
        let tight = frame(2, 2, 8);
        assert!(matches!(tight.packed(), Cow::Borrowed(_)));
    }

    #[test]
    fn a_short_buffer_is_refused() {
        let mut short = frame(4, 4, 16);
        short.data.truncate(60);
        assert!(short.validate().is_err());
        assert!(frame(4, 4, 8).validate().is_err());
        // The last row needs no padding.
        let mut last_row_unpadded = frame(2, 2, 12);
        last_row_unpadded.data.truncate(20);
        last_row_unpadded.validate().unwrap();
    }

    #[test]
    fn rgb_reads_either_byte_order() {
        let mut bgr = frame(1, 1, 4);
        bgr.data = vec![1, 2, 3, 255];
        assert_eq!(bgr.rgb_at(0, 0), [3, 2, 1]);
        bgr.format = PixelFormat::Rgbx8;
        assert_eq!(bgr.rgb_at(0, 0), [1, 2, 3]);
    }
}
