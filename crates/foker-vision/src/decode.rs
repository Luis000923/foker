//! Bounded decoding: limits, metadata (EXIF orientation and GPS presence) and animation detection.

use std::io::Cursor;

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbaImage};

use crate::VisionError;

/// Hard ceilings: a caller may lower the defaults but never raise them beyond these.
const HARD_MAX_BYTES: u64 = 64 * 1024 * 1024;
const HARD_MAX_PIXELS: u64 = 100_000_000;
const MAX_SIDE: u32 = 32_767;
/// Ceiling of the decoded pixel buffer: 40 M pixels of RGBA8 fit, the same pixels in 16 bits do not.
const MAX_ALLOC: u64 = 256 * 1024 * 1024;
/// Frames counted in an animation before giving up.
const MAX_FRAMES: u32 = 10_000;

/// Size limits of an input image.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Maximum encoded size in bytes.
    pub max_bytes: u64,
    /// Maximum number of pixels (width × height).
    pub max_pixels: u64,
}

impl Limits {
    /// Refuses an encoded size over the limit. A caller can ask before it copies the data.
    pub fn check_bytes(self, len: usize) -> Result<(), VisionError> {
        let max_bytes = self.max_bytes.min(HARD_MAX_BYTES);
        if len as u64 > max_bytes {
            return Err(VisionError::Limit(format!(
                "{len} bytes, maximum {max_bytes}"
            )));
        }
        Ok(())
    }
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_bytes: 20 * 1024 * 1024,
            max_pixels: 40_000_000,
        }
    }
}

/// Rectangle in displayed (orientation applied) pixel coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Region {
    /// Left edge.
    pub x: u32,
    /// Top edge.
    pub y: u32,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
}

pub(crate) struct Decoded {
    pub format: &'static str,
    /// Orientation applied, composited pixels are not yet flattened.
    pub image: RgbaImage,
    pub frames: u32,
    pub orientation: u8,
    pub has_gps: bool,
}

fn malformed(error: impl std::fmt::Display) -> VisionError {
    VisionError::Malformed(error.to_string().chars().take(200).collect())
}

pub(crate) fn decode(bytes: &[u8], limits: Limits) -> Result<Decoded, VisionError> {
    let max_pixels = limits.max_pixels.min(HARD_MAX_PIXELS);
    limits.check_bytes(bytes.len())?;
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(malformed)?;
    let (format, name) = match reader.format() {
        Some(f @ ImageFormat::Png) => (f, "png"),
        Some(f @ ImageFormat::Jpeg) => (f, "jpeg"),
        Some(f @ ImageFormat::Gif) => (f, "gif"),
        Some(f @ ImageFormat::WebP) => (f, "webp"),
        Some(f @ ImageFormat::Bmp) => (f, "bmp"),
        _ => return Err(VisionError::Unsupported),
    };
    let mut decoder_limits = image::Limits::default();
    decoder_limits.max_image_width = Some(MAX_SIDE);
    decoder_limits.max_image_height = Some(MAX_SIDE);
    decoder_limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(decoder_limits);
    let mut decoder = reader.into_decoder().map_err(malformed)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 {
        return Err(VisionError::Malformed("empty image".to_owned()));
    }
    if u64::from(width) * u64::from(height) > max_pixels || width > MAX_SIDE || height > MAX_SIDE {
        return Err(VisionError::Limit(format!(
            "{width}x{height} pixels, maximum {max_pixels}"
        )));
    }
    if decoder.total_bytes() > MAX_ALLOC {
        return Err(VisionError::Limit(format!(
            "{} decoded bytes, maximum {MAX_ALLOC}",
            decoder.total_bytes()
        )));
    }
    // The JPEG decoder fills the missing part of a cut file with grey instead of failing.
    if format == ImageFormat::Jpeg {
        jpeg_complete(bytes).map_err(|reason| VisionError::Malformed(reason.to_owned()))?;
    }
    // Metadata is optional: a broken EXIF block does not make the pixels unreadable.
    let exif = decoder.exif_metadata().ok().flatten().unwrap_or_default();
    let orientation = Orientation::from_exif_chunk(&exif).unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).map_err(malformed)?;
    image.apply_orientation(orientation);
    Ok(Decoded {
        format: name,
        image: image.into_rgba8(),
        frames: frames(bytes, format),
        orientation: orientation.to_exif(),
        has_gps: has_gps(&exif),
    })
}

/// Number of frames, at least 1.
fn frames(bytes: &[u8], format: ImageFormat) -> u32 {
    match format {
        ImageFormat::Png => apng_frames(bytes),
        ImageFormat::WebP => webp_frames(bytes),
        ImageFormat::Gif => gif_frames(bytes),
        _ => 1,
    }
    .clamp(1, MAX_FRAMES)
}

/// `num_frames` of the `acTL` chunk, which precedes the image data of an animated PNG.
fn apng_frames(bytes: &[u8]) -> u32 {
    let mut at = 8usize;
    while let Some(header) = bytes.get(at..at.saturating_add(8)) {
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        match &header[4..] {
            b"acTL" => {
                return bytes
                    .get(at + 8..at + 12)
                    .map_or(1, |b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
            }
            b"IDAT" => break,
            _ => at = at.saturating_add(length).saturating_add(12),
        }
    }
    1
}

/// Number of `ANMF` chunks of a WebP container.
fn webp_frames(bytes: &[u8]) -> u32 {
    let mut at = 12usize;
    let mut frames = 0;
    while let Some(header) = bytes.get(at..at.saturating_add(8)) {
        let length = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        frames += u32::from(&header[..4] == b"ANMF");
        at = at
            .saturating_add(8)
            .saturating_add(length)
            .saturating_add(length & 1);
    }
    frames
}

/// Checks that an end-of-image marker follows the first scan. Header segments are skipped by length, so
/// the marker of an embedded thumbnail does not count.
fn jpeg_complete(bytes: &[u8]) -> Result<(), &'static str> {
    const TRUNCATED: &str = "truncated JPEG: no end-of-image marker";
    let mut at = 2usize;
    while let Some(segment) = bytes.get(at..at.saturating_add(4)) {
        if segment[0] != 0xFF {
            return Err("invalid JPEG: unexpected bytes between header segments");
        }
        match segment[1] {
            0xFF => at += 1,
            0xDA => {
                let ended = bytes[at..].windows(2).any(|w| w == [0xFF, 0xD9]);
                return if ended { Ok(()) } else { Err(TRUNCATED) };
            }
            0x01 | 0xD0..=0xD8 => at += 2,
            _ => at += 2 + usize::from(u16::from_be_bytes([segment[2], segment[3]])),
        }
    }
    Err(TRUNCATED)
}

/// Counts image descriptors by walking the GIF block structure.
fn gif_frames(bytes: &[u8]) -> u32 {
    fn skip_sub_blocks(bytes: &[u8], mut at: usize) -> Option<usize> {
        loop {
            let size = usize::from(*bytes.get(at)?);
            at += 1 + size;
            if size == 0 {
                return Some(at);
            }
        }
    }
    let table = |packed: u8| {
        if packed & 0x80 == 0 {
            0
        } else {
            3usize << ((packed & 7) + 1)
        }
    };
    let Some(&packed) = bytes.get(10) else {
        return 0;
    };
    let mut at = 13 + table(packed);
    let mut frames = 0;
    while frames < MAX_FRAMES {
        let next = match bytes.get(at) {
            Some(0x21) => skip_sub_blocks(bytes, at + 2),
            Some(0x2C) => {
                frames += 1;
                bytes
                    .get(at + 9)
                    .and_then(|&p| skip_sub_blocks(bytes, at + 11 + table(p)))
            }
            _ => None,
        };
        match next {
            Some(n) => at = n,
            None => break,
        }
    }
    frames
}

/// `true` when IFD0 of the EXIF TIFF structure points to a GPS IFD. Coordinates are never read.
fn has_gps(exif: &[u8]) -> bool {
    let tiff = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let little = match tiff.get(..2) {
        Some(b"II") => true,
        Some(b"MM") => false,
        _ => return false,
    };
    let u16_at = |at: usize| {
        let b: [u8; 2] = tiff.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little {
            u16::from_le_bytes(b)
        } else {
            u16::from_be_bytes(b)
        })
    };
    let u32_at = |at: usize| {
        let b: [u8; 4] = tiff.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if little {
            u32::from_le_bytes(b)
        } else {
            u32::from_be_bytes(b)
        })
    };
    let Some(ifd) = u32_at(4).map(|v| v as usize) else {
        return false;
    };
    let count = u16_at(ifd).unwrap_or(0).min(512);
    (0..usize::from(count)).any(|i| u16_at(ifd.saturating_add(2 + i * 12)) == Some(0x8825))
}
