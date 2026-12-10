//! From a captured frame to the bytes a viewer receives: fit it inside the
//! requested size, then encode it as JPEG (streams, screenshots) or PNG
//! (screenshots that ask for it).

use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};

use crate::error::ScreenError;
use crate::types::{Frame, PixelFormat};

pub(crate) mod capture;

pub const DEFAULT_MAX_SIZE: u32 = 1920;
pub const DEFAULT_QUALITY: u8 = 70;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Jpeg { quality: u8 },
    Png,
}

impl ImageFormat {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Jpeg { .. } => "image/jpeg",
            Self::Png => "image/png",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncodeOptions {
    pub max_width: u32,
    pub max_height: u32,
    pub format: ImageFormat,
}

impl Default for EncodeOptions {
    fn default() -> Self {
        Self {
            max_width: DEFAULT_MAX_SIZE,
            max_height: DEFAULT_MAX_SIZE,
            format: ImageFormat::Jpeg {
                quality: DEFAULT_QUALITY,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Encoded {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// The largest size with `width`×`height`'s aspect that fits `max_width`×`max_height`,
/// never larger than the source.
pub fn fit(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
    let scale = (f64::from(max_width) / f64::from(width))
        .min(f64::from(max_height) / f64::from(height))
        .min(1.0);
    if scale >= 1.0 {
        return (width, height);
    }
    let scaled = |extent: u32| ((f64::from(extent) * scale).round() as u32).max(1);
    (scaled(width), scaled(height))
}

pub fn encode(frame: &Frame, options: &EncodeOptions) -> Result<Encoded, ScreenError> {
    frame.validate()?;
    let (width, height) = fit(
        frame.width,
        frame.height,
        options.max_width,
        options.max_height,
    );
    let packed = frame.packed();
    let resized;
    let pixels: &[u8] = if (width, height) == (frame.width, frame.height) {
        &packed
    } else {
        resized = resize(&packed, frame.width, frame.height, width, height)?;
        &resized
    };
    let bytes = match options.format {
        ImageFormat::Jpeg { quality } => jpeg(pixels, width, height, frame.format, quality)?,
        ImageFormat::Png => png(pixels, width, height, frame.format)?,
    };
    Ok(Encoded {
        bytes,
        width,
        height,
    })
}

fn failed(what: &str, error: impl std::fmt::Display) -> ScreenError {
    ScreenError::Other(format!("could not {what} the frame: {error}"))
}

fn resize(
    pixels: &[u8],
    width: u32,
    height: u32,
    to_width: u32,
    to_height: u32,
) -> Result<Vec<u8>, ScreenError> {
    let source = ImageRef::new(width, height, pixels, PixelType::U8x4)
        .map_err(|error| failed("resize", error))?;
    let mut target = Image::new(to_width, to_height, PixelType::U8x4);
    // The fourth byte is alpha in some formats and padding in others, and
    // screens are opaque: never premultiply by it.
    let options = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear))
        .use_alpha(false);
    Resizer::new()
        .resize(&source, &mut target, &options)
        .map_err(|error| failed("resize", error))?;
    Ok(target.into_vec())
}

fn jpeg(
    pixels: &[u8],
    width: u32,
    height: u32,
    format: PixelFormat,
    quality: u8,
) -> Result<Vec<u8>, ScreenError> {
    let (Ok(w), Ok(h)) = (u16::try_from(width), u16::try_from(height)) else {
        return Err(failed("encode", "it is larger than JPEG allows"));
    };
    let color = if format.is_bgr() {
        jpeg_encoder::ColorType::Bgra
    } else {
        jpeg_encoder::ColorType::Rgba
    };
    let mut bytes = Vec::with_capacity(pixels.len() / 10);
    jpeg_encoder::Encoder::new(&mut bytes, quality.clamp(1, 100))
        .encode(pixels, w, h, color)
        .map_err(|error| failed("encode", error))?;
    Ok(bytes)
}

fn png(
    pixels: &[u8],
    width: u32,
    height: u32,
    format: PixelFormat,
) -> Result<Vec<u8>, ScreenError> {
    let (pixels, _) = pixels.as_chunks::<4>();
    let rgb: Vec<u8> = if format.is_bgr() {
        pixels.iter().flat_map(|&[b, g, r, _]| [r, g, b]).collect()
    } else {
        pixels.iter().flat_map(|&[r, g, b, _]| [r, g, b]).collect()
    };
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder
        .write_header()
        .map_err(|error| failed("encode", error))?;
    writer
        .write_image_data(&rgb)
        .map_err(|error| failed("encode", error))?;
    writer.finish().map_err(|error| failed("encode", error))?;
    Ok(bytes)
}

/// For backends that cannot tell when the screen changed: remembers the last
/// frame returned and says whether a new one differs from it.
#[derive(Debug, Default)]
pub struct ChangeFilter {
    last: Option<(u32, u32, PixelFormat, Vec<u8>)>,
}

impl ChangeFilter {
    /// True for the first frame and for every frame unlike the previous one.
    pub fn changed(&mut self, frame: &Frame) -> bool {
        let packed = frame.packed();
        if let Some((width, height, format, last)) = &self.last
            && (*width, *height, *format) == (frame.width, frame.height, frame.format)
            && last.as_slice() == packed.as_ref()
        {
            return false;
        }
        self.last = Some((frame.width, frame.height, frame.format, packed.into_owned()));
        true
    }

    /// Forget the last frame, so the next one counts as changed.
    pub fn reset(&mut self) {
        self.last = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: u32, height: u32, format: PixelFormat, rgb: [u8; 3]) -> Frame {
        let pixel = if format.is_bgr() {
            [rgb[2], rgb[1], rgb[0], 0]
        } else {
            [rgb[0], rgb[1], rgb[2], 0]
        };
        Frame {
            width,
            height,
            stride: width as usize * 4,
            format,
            data: pixel.repeat(width as usize * height as usize),
        }
    }

    #[test]
    fn fit_keeps_the_aspect_and_never_upscales() {
        assert_eq!(fit(3840, 2160, 1920, 1920), (1920, 1080));
        assert_eq!(fit(1280, 800, 1920, 1920), (1280, 800));
        assert_eq!(fit(1080, 1920, 1568, 1568), (882, 1568));
        assert_eq!(fit(2560, 1440, 640, 100), (178, 100));
        assert_eq!(fit(5000, 2, 100, 100), (100, 1));
    }

    #[test]
    fn jpeg_frames_come_out_at_the_fitted_size() {
        let frame = solid(800, 600, PixelFormat::Bgrx8, [200, 30, 30]);
        let encoded = encode(
            &frame,
            &EncodeOptions {
                max_width: 400,
                max_height: 400,
                format: ImageFormat::Jpeg { quality: 70 },
            },
        )
        .unwrap();
        assert_eq!((encoded.width, encoded.height), (400, 300));
        assert_eq!(&encoded.bytes[..2], &[0xff, 0xd8]);
    }

    #[test]
    fn padding_bytes_do_not_darken_a_downscaled_frame() {
        // Bgrx with a zero fourth byte: premultiplying by it would turn the frame black.
        let frame = solid(64, 64, PixelFormat::Bgrx8, [250, 250, 250]);
        let packed = frame.packed();
        let half = resize(&packed, 64, 64, 32, 32).unwrap();
        assert!(
            half.as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[..3] == [250, 250, 250])
        );
    }

    #[test]
    fn png_keeps_the_colors_in_rgb_order() {
        let frame = solid(3, 2, PixelFormat::Bgra8, [10, 20, 30]);
        let encoded = encode(
            &frame,
            &EncodeOptions {
                format: ImageFormat::Png,
                ..EncodeOptions::default()
            },
        )
        .unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(encoded.bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        assert_eq!(&pixels[..3], &[10, 20, 30]);
        assert_eq!((reader.info().width, reader.info().height), (3, 2));
    }

    #[test]
    fn a_malformed_frame_is_an_error_not_a_panic() {
        let mut frame = solid(10, 10, PixelFormat::Rgba8, [0, 0, 0]);
        frame.data.truncate(10);
        assert!(encode(&frame, &EncodeOptions::default()).is_err());
    }

    #[test]
    fn the_change_filter_ignores_row_padding() {
        let mut filter = ChangeFilter::default();
        let mut frame = solid(4, 2, PixelFormat::Bgra8, [1, 2, 3]);
        assert!(filter.changed(&frame));
        assert!(!filter.changed(&frame));

        let mut padded = frame.clone();
        padded.stride = 20;
        padded.data = frame
            .data
            .chunks(16)
            .flat_map(|row| row.iter().copied().chain([9, 9, 9, 9]))
            .collect();
        assert!(!filter.changed(&padded));

        frame.data[5] = 99;
        assert!(filter.changed(&frame));
        assert!(!filter.changed(&frame));
        filter.reset();
        assert!(filter.changed(&frame));
    }
}
