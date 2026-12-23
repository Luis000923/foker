//! Pixel comparison of a reference image with an actual one.

use std::io::Cursor;

use image::{ImageFormat, Rgba, RgbaImage};

use crate::VisionError;
use crate::analyze::{components, dhash, flatten};
use crate::decode::{Limits, Region, decode};

/// Side of the cells that group changed pixels into regions.
const CELL: u32 = 16;
/// Maximum number of changed regions returned.
const MAX_REGIONS: usize = 32;

/// Options of [`compare`].
#[derive(Debug, Clone, Copy)]
pub struct CompareOptions {
    /// Size limits of each input.
    pub limits: Limits,
    /// A pixel changed when some channel differs by more than this.
    pub tolerance: u8,
    /// Also render a diff PNG.
    pub diff: bool,
}

impl Default for CompareOptions {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            tolerance: 16,
            diff: false,
        }
    }
}

/// Result of [`compare`].
#[derive(Debug, Clone)]
pub struct Comparison {
    /// Displayed size of the reference.
    pub reference: (u32, u32),
    /// Displayed size of the actual image.
    pub actual: (u32, u32),
    /// The two sizes differ.
    pub size_mismatch: bool,
    /// Frames of the reference and of the actual image. Only the first one of each is compared.
    pub frames: (u32, u32),
    /// Hamming distance between the difference hashes, 0–64.
    pub dhash_distance: u32,
    /// Changed pixels over the union canvas; pixels present in one image only count as changed.
    pub changed_ratio: f64,
    /// Mean absolute channel difference over the overlap, 0–255.
    pub mean_delta: f64,
    /// Bounding boxes of the changed areas, largest first.
    pub regions: Vec<Region>,
    /// Faded reference with changed pixels in red, when requested.
    pub diff_png: Option<Vec<u8>>,
}

/// Compares two encoded images.
pub fn compare(
    reference: &[u8],
    actual: &[u8],
    options: CompareOptions,
) -> Result<Comparison, VisionError> {
    let first = decode(reference, options.limits)?;
    let second = decode(actual, options.limits)?;
    let frames = (first.frames, second.frames);
    let (a, b) = (first.image, second.image);
    let (aw, ah) = a.dimensions();
    let (bw, bh) = b.dimensions();
    let (w, h) = (aw.max(bw), ah.max(bh));
    // Two inputs within the limit can still span a much larger union (1×N against N×1).
    if u64::from(w) * u64::from(h) > 2 * options.limits.max_pixels {
        return Err(VisionError::Limit(format!("{w}x{h} comparison canvas")));
    }
    let (cols, rows) = (w.div_ceil(CELL), h.div_ceil(CELL));
    let mut cells = vec![false; (cols * rows) as usize];
    let mut diff = options.diff.then(|| RgbaImage::new(w, h));
    let (mut changed, mut delta, mut overlap) = (0u64, 0u64, 0u64);
    for y in 0..h {
        for x in 0..w {
            let pa = (x < aw && y < ah).then(|| flatten(a.get_pixel(x, y).0));
            let pb = (x < bw && y < bh).then(|| flatten(b.get_pixel(x, y).0));
            // Opaque white and full transparency look alike once composited: compare opacity too.
            let opacity = pa.is_some()
                && pb.is_some()
                && a.get_pixel(x, y).0[3].abs_diff(b.get_pixel(x, y).0[3]) > options.tolerance;
            let differs = match (pa, pb) {
                (Some(pa), Some(pb)) => {
                    let d = [0, 1, 2].map(|i| pa[i].abs_diff(pb[i]));
                    delta += d.iter().map(|&v| u64::from(v)).sum::<u64>();
                    overlap += 1;
                    opacity || d.iter().any(|&v| v > options.tolerance)
                }
                (None, None) => false,
                _ => true,
            };
            if differs {
                changed += 1;
                cells[((y / CELL) * cols + x / CELL) as usize] = true;
            }
            if let Some(out) = diff.as_mut() {
                let pixel = if differs {
                    Rgba([255, 0, 0, 255])
                } else {
                    let c = pa.unwrap_or([255, 255, 255]).map(|v| 170 + v / 3);
                    Rgba([c[0], c[1], c[2], 255])
                };
                out.put_pixel(x, y, pixel);
            }
        }
    }
    let mut found = components(cols, rows, |i| cells[i], |_, _| true, |_| [255, 0, 0]);
    found.sort_by(|a, b| b.cells.cmp(&a.cells).then((a.y0, a.x0).cmp(&(b.y0, b.x0))));
    found.truncate(MAX_REGIONS);
    let regions = found
        .iter()
        .map(|c| Region {
            x: c.x0 * CELL,
            y: c.y0 * CELL,
            width: ((c.x1 + 1) * CELL).min(w) - c.x0 * CELL,
            height: ((c.y1 + 1) * CELL).min(h) - c.y0 * CELL,
        })
        .collect();
    let diff_png = match diff {
        Some(image) => {
            let mut out = Cursor::new(Vec::new());
            image
                .write_to(&mut out, ImageFormat::Png)
                .map_err(|e| VisionError::Malformed(e.to_string()))?;
            Some(out.into_inner())
        }
        None => None,
    };
    Ok(Comparison {
        reference: (aw, ah),
        actual: (bw, bh),
        size_mismatch: (aw, ah) != (bw, bh),
        frames,
        dhash_distance: (dhash(&a) ^ dhash(&b)).count_ones(),
        changed_ratio: changed as f64 / (u64::from(w) * u64::from(h)) as f64,
        mean_delta: if overlap == 0 {
            0.0
        } else {
            (delta as f64 / (overlap * 3) as f64 * 100.0).round() / 100.0
        },
        regions,
        diff_png,
    })
}
