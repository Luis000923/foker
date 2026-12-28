//! Image analysis and comparison: only type conversion over `foker-vision`.

use foker_map::FokerCode;
use foker_vision::{Limits, Region, VisionError};
use napi::bindgen_prelude::{Buffer, PromiseRaw};
use napi_derive::napi;

use crate::NativeResult;
use crate::engine::blocking;

/// Rectangle in displayed pixel coordinates.
#[napi(object)]
pub struct ImageRegion {
    /// Left edge.
    pub x: u32,
    /// Top edge.
    pub y: u32,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
}

/// Options of `analyzeImage`.
#[napi(object)]
pub struct AnalyzeImageOptions {
    /// Maximum encoded bytes (default 20 MiB, ceiling 64 MiB).
    pub max_bytes: Option<u32>,
    /// Maximum pixels (default 40 000 000, ceiling 100 000 000).
    pub max_pixels: Option<u32>,
    /// Analyse only this region.
    pub region: Option<ImageRegion>,
    /// Palette size, 1–8.
    pub colors: Option<u32>,
    /// Maximum blocks, 0–64.
    pub blocks: Option<u32>,
}

/// Palette entry.
#[napi(object)]
pub struct ImageSwatch {
    /// `#rrggbb`.
    pub hex: String,
    /// Fraction of samples.
    pub share: f64,
}

/// Content block.
#[napi(object)]
pub struct ImageBlock {
    /// Left edge.
    pub x: u32,
    /// Top edge.
    pub y: u32,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
    /// Fraction of the analysed area.
    pub share: f64,
    /// Dominant colour.
    pub hex: String,
    /// Index of the containing block.
    pub parent: Option<u32>,
}

/// Result of `analyzeImage`.
#[napi(object)]
pub struct ImageAnalysis {
    /// Version of the analysis algorithms.
    pub engine_version: u32,
    /// Container format.
    pub format: String,
    /// Displayed width.
    pub width: u32,
    /// Displayed height.
    pub height: u32,
    /// Has non-opaque pixels.
    pub alpha: bool,
    /// Has more than one frame.
    pub animated: bool,
    /// EXIF orientation, 1–8.
    pub orientation: u32,
    /// EXIF references GPS data.
    pub has_gps: bool,
    /// Dominant colours.
    pub palette: Vec<ImageSwatch>,
    /// Mean relative luminance.
    pub luminance: f64,
    /// Luminance standard deviation.
    pub contrast: f64,
    /// Difference hash, 16 hex digits.
    pub dhash: String,
    /// Background colour.
    pub background: String,
    /// Content blocks, largest first.
    pub blocks: Vec<ImageBlock>,
    /// Blocks before truncation.
    pub block_count: u32,
    /// Edge accuracy in pixels.
    pub precision: u32,
    /// Analysed region.
    pub region: Option<ImageRegion>,
}

/// Options of `compareImages`.
#[napi(object)]
pub struct CompareImagesOptions {
    /// Maximum encoded bytes per input.
    pub max_bytes: Option<u32>,
    /// Maximum pixels per input.
    pub max_pixels: Option<u32>,
    /// Per-channel tolerance, 0–255 (default 16).
    pub tolerance: Option<u32>,
    /// Return a diff PNG.
    pub diff: Option<bool>,
}

/// Size of an image.
#[napi(object)]
pub struct ImageSize {
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
}

/// Result of `compareImages`.
#[napi(object)]
pub struct ImageComparison {
    /// Reference size.
    pub reference: ImageSize,
    /// Actual size.
    pub actual: ImageSize,
    /// Sizes differ.
    pub size_mismatch: bool,
    /// Frames of the reference.
    pub reference_frames: u32,
    /// Frames of the actual image.
    pub actual_frames: u32,
    /// Difference-hash Hamming distance.
    pub dhash_distance: u32,
    /// Fraction of changed pixels.
    pub changed_ratio: f64,
    /// Mean channel difference over the overlap.
    pub mean_delta: f64,
    /// Changed areas.
    pub regions: Vec<ImageRegion>,
    /// Diff image.
    pub diff_png: Option<Buffer>,
}

fn vision_error(error: VisionError) -> napi::Error<FokerCode> {
    napi::Error::new(FokerCode::Inp001, error.to_string())
}

fn limits(max_bytes: Option<u32>, max_pixels: Option<u32>) -> Limits {
    let defaults = Limits::default();
    Limits {
        max_bytes: max_bytes.map_or(defaults.max_bytes, u64::from),
        max_pixels: max_pixels.map_or(defaults.max_pixels, u64::from),
    }
}

fn region(r: Region) -> ImageRegion {
    ImageRegion {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
    }
}

fn analyze(bytes: &[u8], options: Option<AnalyzeImageOptions>) -> NativeResult<ImageAnalysis> {
    let mut wanted = foker_vision::Options::default();
    if let Some(o) = options {
        wanted.limits = limits(o.max_bytes, o.max_pixels);
        wanted.region = o.region.map(|r| Region {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
        });
        wanted.colors = o.colors.unwrap_or(wanted.colors);
        wanted.blocks = o.blocks.unwrap_or(wanted.blocks);
    }
    let a = foker_vision::analyze(bytes, wanted).map_err(vision_error)?;
    Ok(ImageAnalysis {
        engine_version: foker_vision::ENGINE_VERSION,
        format: a.format.to_owned(),
        width: a.width,
        height: a.height,
        alpha: a.alpha,
        animated: a.animated,
        orientation: u32::from(a.orientation),
        has_gps: a.has_gps,
        palette: a
            .palette
            .into_iter()
            .map(|s| ImageSwatch {
                hex: s.hex,
                share: s.share,
            })
            .collect(),
        luminance: a.luminance,
        contrast: a.contrast,
        dhash: a.dhash,
        background: a.background,
        blocks: a
            .blocks
            .into_iter()
            .map(|b| ImageBlock {
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                share: b.share,
                hex: b.hex,
                parent: b.parent,
            })
            .collect(),
        block_count: a.block_count,
        precision: a.precision,
        region: a.region.map(region),
    })
}

/// The input as owned bytes, for the work off the Node thread. The size is checked before the copy.
fn owned(bytes: &Buffer, limits: Limits) -> NativeResult<Vec<u8>> {
    limits.check_bytes(bytes.len()).map_err(vision_error)?;
    Ok(bytes.to_vec())
}

/// Structured description of an encoded image, off the Node thread.
#[napi]
pub fn analyze_image<'env>(
    env: &'env napi::Env,
    bytes: Buffer,
    options: Option<AnalyzeImageOptions>,
) -> napi::Result<PromiseRaw<'env, ImageAnalysis>> {
    let max = options.as_ref();
    let bytes = owned(&bytes, limits(max.and_then(|o| o.max_bytes), None));
    env.spawn_future(blocking(move || analyze(&bytes?, options)))
}

/// Pixel comparison of two encoded images, off the Node thread.
#[napi]
pub fn compare_images<'env>(
    env: &'env napi::Env,
    reference: Buffer,
    actual: Buffer,
    options: Option<CompareImagesOptions>,
) -> napi::Result<PromiseRaw<'env, ImageComparison>> {
    let max = limits(options.as_ref().and_then(|o| o.max_bytes), None);
    let (a, b) = (owned(&reference, max), owned(&actual, max));
    env.spawn_future(blocking(move || {
        let (a, b) = (a?, b?);
        let mut wanted = foker_vision::CompareOptions::default();
        if let Some(o) = options {
            wanted.limits = limits(o.max_bytes, o.max_pixels);
            wanted.tolerance = o.tolerance.map_or(wanted.tolerance, |v| v.min(255) as u8);
            wanted.diff = o.diff.unwrap_or(false);
        }
        let c = foker_vision::compare(&a, &b, wanted).map_err(vision_error)?;
        Ok(ImageComparison {
            reference: ImageSize {
                width: c.reference.0,
                height: c.reference.1,
            },
            actual: ImageSize {
                width: c.actual.0,
                height: c.actual.1,
            },
            size_mismatch: c.size_mismatch,
            reference_frames: c.frames.0,
            actual_frames: c.frames.1,
            dhash_distance: c.dhash_distance,
            changed_ratio: c.changed_ratio,
            mean_delta: c.mean_delta,
            regions: c.regions.into_iter().map(region).collect(),
            diff_png: c.diff_png.map(Buffer::from),
        })
    }))
}
