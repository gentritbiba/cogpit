//! From a compositor's shared-memory buffer to a [`Frame`] as the person
//! sees the display: pixel formats we read, then the buffer's vertical flip
//! and output transform undone.

use wayland_client::protocol::wl_output::Transform;
use wayland_client::protocol::wl_shm::Format;

use crate::types::{Frame, PixelFormat};

/// The formats we can read, most wanted first.
const READABLE: [Format; 8] = [
    Format::Xrgb8888,
    Format::Argb8888,
    Format::Xbgr8888,
    Format::Abgr8888,
    Format::Xrgb2101010,
    Format::Argb2101010,
    Format::Xbgr2101010,
    Format::Abgr2101010,
];

/// The format to ask for among those the compositor offers.
pub(super) fn choose(offered: &[Format]) -> Option<Format> {
    READABLE
        .iter()
        .copied()
        .find(|format| offered.contains(format))
}

pub(super) fn readable(format: Format) -> bool {
    READABLE.contains(&format)
}

/// A buffer as the compositor filled it.
pub(super) struct Raw {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub format: Format,
    pub data: Vec<u8>,
}

pub(super) fn to_frame(raw: Raw, transform: Transform, y_invert: bool) -> Frame {
    let mut frame = match raw.format {
        Format::Xrgb8888 => frame_of(raw, PixelFormat::Bgrx8),
        Format::Argb8888 => frame_of(raw, PixelFormat::Bgra8),
        Format::Xbgr8888 => frame_of(raw, PixelFormat::Rgbx8),
        Format::Abgr8888 => frame_of(raw, PixelFormat::Rgba8),
        _ => from_10_bit(&raw),
    };
    if y_invert {
        flip_rows(&mut frame);
    }
    if transform != Transform::Normal {
        frame = untransform(&frame, transform);
    }
    frame
}

fn frame_of(raw: Raw, format: PixelFormat) -> Frame {
    Frame {
        width: raw.width,
        height: raw.height,
        stride: raw.stride,
        format,
        data: raw.data,
    }
}

/// 2:10:10:10 pixels, read as little-endian words, to 8-bit BGRx.
fn from_10_bit(raw: &Raw) -> Frame {
    let red_high = matches!(raw.format, Format::Xrgb2101010 | Format::Argb2101010);
    let width = raw.width as usize;
    let mut data = Vec::with_capacity(width * 4 * raw.height as usize);
    for row in raw.data.chunks(raw.stride).take(raw.height as usize) {
        for pixel in row[..width * 4].as_chunks::<4>().0 {
            let word = u32::from_le_bytes(*pixel);
            let channel = |shift: u32| ((word >> (shift + 2)) & 0xff) as u8;
            let (low, middle, high) = (channel(0), channel(10), channel(20));
            let (red, blue) = if red_high { (high, low) } else { (low, high) };
            data.extend_from_slice(&[blue, middle, red, 0xff]);
        }
    }
    Frame {
        width: raw.width,
        height: raw.height,
        stride: width * 4,
        format: PixelFormat::Bgrx8,
        data,
    }
}

fn flip_rows(frame: &mut Frame) {
    let (stride, height) = (frame.stride, frame.height as usize);
    for top in 0..height / 2 {
        let bottom = height - 1 - top;
        let (upper, lower) = frame.data.split_at_mut(bottom * stride);
        upper[top * stride..top * stride + stride].swap_with_slice(&mut lower[..stride]);
    }
}

/// The picture with `transform` undone: a buffer of an output turned 90°
/// becomes the upright picture the person looks at.
fn untransform(frame: &Frame, transform: Transform) -> Frame {
    let (width, height) = (frame.width as usize, frame.height as usize);
    let turned = matches!(
        transform,
        Transform::_90 | Transform::_270 | Transform::Flipped90 | Transform::Flipped270
    );
    let (out_width, out_height) = if turned {
        (height, width)
    } else {
        (width, height)
    };
    let source = |x: usize, y: usize| -> (usize, usize) {
        match transform {
            Transform::_90 => (y, height - 1 - x),
            Transform::_180 => (width - 1 - x, height - 1 - y),
            Transform::_270 => (width - 1 - y, x),
            Transform::Flipped => (width - 1 - x, y),
            Transform::Flipped90 => (y, x),
            Transform::Flipped180 => (x, height - 1 - y),
            Transform::Flipped270 => (width - 1 - y, height - 1 - x),
            _ => (x, y),
        }
    };
    let mut data = vec![0; out_width * out_height * 4];
    for (y, row) in data.chunks_exact_mut(out_width * 4).enumerate() {
        for (x, pixel) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let (sx, sy) = source(x, y);
            let at = sy * frame.stride + sx * 4;
            pixel.copy_from_slice(&frame.data[at..at + 4]);
        }
    }
    Frame {
        width: out_width as u32,
        height: out_height as u32,
        stride: out_width * 4,
        format: frame.format,
        data,
    }
}

/// The size of `width`×`height` after `transform`.
pub(super) fn transformed(width: u32, height: u32, transform: Transform) -> (u32, u32) {
    match transform {
        Transform::_90 | Transform::_270 | Transform::Flipped90 | Transform::Flipped270 => {
            (height, width)
        }
        _ => (width, height),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 3×2 Xrgb8888 buffer whose pixels hold their own index in blue.
    fn numbered(stride: usize) -> Raw {
        let mut data = vec![0xee; stride * 2];
        for index in 0..6 {
            let at = (index / 3) * stride + (index % 3) * 4;
            data[at..at + 4].copy_from_slice(&[index as u8, 0, 0, 0]);
        }
        Raw {
            width: 3,
            height: 2,
            stride,
            format: Format::Xrgb8888,
            data,
        }
    }

    fn indices(frame: &Frame) -> Vec<Vec<u8>> {
        (0..frame.height)
            .map(|y| (0..frame.width).map(|x| frame.rgb_at(x, y)[2]).collect())
            .collect()
    }

    #[test]
    fn the_preferred_readable_format_is_chosen() {
        assert_eq!(
            choose(&[Format::Abgr8888, Format::Xrgb8888]),
            Some(Format::Xrgb8888)
        );
        assert_eq!(
            choose(&[Format::Rgb565, Format::Xbgr2101010]),
            Some(Format::Xbgr2101010)
        );
        assert_eq!(choose(&[Format::Rgb565]), None);
    }

    #[test]
    fn eight_bit_buffers_pass_through_with_their_stride() {
        let frame = to_frame(numbered(16), Transform::Normal, false);
        assert_eq!((frame.format, frame.stride), (PixelFormat::Bgrx8, 16));
        assert_eq!(indices(&frame), [[0, 1, 2], [3, 4, 5]]);
    }

    #[test]
    fn a_y_inverted_buffer_is_flipped() {
        let frame = to_frame(numbered(12), Transform::Normal, true);
        assert_eq!(indices(&frame), [[3, 4, 5], [0, 1, 2]]);
    }

    #[test]
    fn transforms_are_undone() {
        let cases = [
            (Transform::_90, vec![vec![3, 0], vec![4, 1], vec![5, 2]]),
            (Transform::_180, vec![vec![5, 4, 3], vec![2, 1, 0]]),
            (Transform::_270, vec![vec![2, 5], vec![1, 4], vec![0, 3]]),
            (Transform::Flipped, vec![vec![2, 1, 0], vec![5, 4, 3]]),
            (
                Transform::Flipped90,
                vec![vec![0, 3], vec![1, 4], vec![2, 5]],
            ),
            (Transform::Flipped180, vec![vec![3, 4, 5], vec![0, 1, 2]]),
            (
                Transform::Flipped270,
                vec![vec![5, 2], vec![4, 1], vec![3, 0]],
            ),
        ];
        for (transform, expected) in cases {
            let frame = to_frame(numbered(16), transform, false);
            frame.validate().unwrap();
            assert_eq!(
                (frame.width, frame.height),
                transformed(3, 2, transform),
                "{transform:?}"
            );
            assert_eq!(indices(&frame), expected, "{transform:?}");
        }
    }

    #[test]
    fn ten_bit_pixels_become_eight_bit() {
        let word = |red: u32, green: u32, blue: u32| (red << 20) | (green << 10) | blue;
        let mut data = Vec::new();
        data.extend_from_slice(&word(0x3ff, 0x200, 0x004).to_le_bytes());
        data.extend_from_slice(&word(0, 0x3fc, 0x3ff).to_le_bytes());
        let raw = |format| Raw {
            width: 2,
            height: 1,
            stride: 8,
            format,
            data: data.clone(),
        };
        let frame = to_frame(raw(Format::Xrgb2101010), Transform::Normal, false);
        assert_eq!(frame.format, PixelFormat::Bgrx8);
        assert_eq!(frame.rgb_at(0, 0), [0xff, 0x80, 0x01]);
        assert_eq!(frame.rgb_at(1, 0), [0, 0xff, 0xff]);
        let swapped = to_frame(raw(Format::Xbgr2101010), Transform::Normal, false);
        assert_eq!(swapped.rgb_at(0, 0), [0x01, 0x80, 0xff]);
    }
}
