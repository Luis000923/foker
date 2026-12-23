//! Structured description of one image: size, palette, luminance, perceptual hash and layout.
//!
//! All segmentation is integer arithmetic over pixel samples, so results do not depend on the platform.

use std::collections::BTreeMap;

use image::RgbaImage;

use crate::VisionError;
use crate::decode::{Decoded, Limits, Region, decode};

/// Longest side of the layout sampling grid, in cells.
const GRID: u32 = 160;
/// Longest side of the palette sampling grid, in samples.
const SAMPLES: u32 = 256;
/// A cell differs from the background above this channel distance.
const FOREGROUND: u8 = 12;
/// Neighbour cells and boxes belong together up to this channel distance.
const SIMILAR: u8 = 32;
/// Components kept for merging; the rest are the smallest ones.
const MAX_COMPONENTS: usize = 512;

pub(crate) type Rgb = [u8; 3];

/// One palette entry.
#[derive(Debug, Clone, PartialEq)]
pub struct Swatch {
    /// `#rrggbb`.
    pub hex: String,
    /// Fraction of sampled pixels in `[0, 1]`.
    pub share: f64,
}

/// A rectangular content block, in pixels of the displayed image.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    /// Left edge.
    pub x: u32,
    /// Top edge.
    pub y: u32,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
    /// Fraction of the analysed area covered by the box.
    pub share: f64,
    /// Dominant colour `#rrggbb`.
    pub hex: String,
    /// Index (in the returned list) of the smallest block that contains this one.
    pub parent: Option<u32>,
}

/// Result of [`analyze`].
#[derive(Debug, Clone)]
pub struct Analysis {
    /// `png`, `jpeg`, `gif`, `webp` or `bmp`.
    pub format: &'static str,
    /// Displayed width of the whole image (EXIF orientation applied).
    pub width: u32,
    /// Displayed height of the whole image.
    pub height: u32,
    /// Some pixel is not fully opaque.
    pub alpha: bool,
    /// More than one frame; only the first one is analysed.
    pub animated: bool,
    /// EXIF orientation (1–8; 1 when absent).
    pub orientation: u8,
    /// The EXIF block references GPS data. Coordinates are never extracted.
    pub has_gps: bool,
    /// Dominant colours, most frequent first.
    pub palette: Vec<Swatch>,
    /// Mean WCAG relative luminance in `[0, 1]`.
    pub luminance: f64,
    /// Standard deviation of the relative luminance.
    pub contrast: f64,
    /// 64-bit difference hash, 16 hex digits.
    pub dhash: String,
    /// Background colour estimated from the border.
    pub background: String,
    /// Content blocks, largest first.
    pub blocks: Vec<Block>,
    /// Blocks found before truncating the list.
    pub block_count: u32,
    /// Block edges are accurate to this many pixels.
    pub precision: u32,
    /// Analysed region, when one was requested.
    pub region: Option<Region>,
}

/// Options of [`analyze`].
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// Size limits.
    pub limits: Limits,
    /// Analyse only this part of the image.
    pub region: Option<Region>,
    /// Palette size, 1–8.
    pub colors: u32,
    /// Maximum number of blocks, 0–64.
    pub blocks: u32,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            region: None,
            colors: 8,
            blocks: 12,
        }
    }
}

pub(crate) fn hex(c: Rgb) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

pub(crate) fn distance(a: Rgb, b: Rgb) -> u8 {
    (0..3).map(|i| a[i].abs_diff(b[i])).max().unwrap_or(0)
}

/// Pixel composited over white.
pub(crate) fn flatten(p: [u8; 4]) -> Rgb {
    let a = u32::from(p[3]);
    [0, 1, 2].map(|i| ((u32::from(p[i]) * a + 255 * (255 - a) + 127) / 255) as u8)
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

/// Describes an encoded image.
pub fn analyze(bytes: &[u8], options: Options) -> Result<Analysis, VisionError> {
    let Decoded {
        format,
        mut image,
        frames,
        orientation,
        has_gps,
    } = decode(bytes, options.limits)?;
    let (width, height) = image.dimensions();
    let mut origin = (0, 0);
    if let Some(r) = options.region {
        let inside = r.width > 0
            && r.height > 0
            && r.x.checked_add(r.width).is_some_and(|v| v <= width)
            && r.y.checked_add(r.height).is_some_and(|v| v <= height);
        if !inside {
            return Err(VisionError::Invalid(format!(
                "region outside the {width}x{height} image"
            )));
        }
        image = image::imageops::crop_imm(&image, r.x, r.y, r.width, r.height).to_image();
        origin = (r.x, r.y);
    }
    let alpha = image.pixels().any(|p| p.0[3] != 255);
    let samples = sample(&image, SAMPLES);
    let (luminance, contrast) = luminance(&samples.cells);
    let grid = sample(&image, GRID);
    let background = background(&grid);
    let (blocks, block_count) = blocks(
        &grid,
        background,
        image.dimensions(),
        origin,
        options.blocks.min(64) as usize,
    );
    Ok(Analysis {
        format,
        width,
        height,
        alpha,
        animated: frames > 1,
        orientation,
        has_gps,
        palette: palette(&samples.cells, options.colors.clamp(1, 8) as usize),
        luminance,
        contrast,
        dhash: format!("{:016x}", dhash(&image)),
        background: hex(background),
        blocks,
        block_count,
        precision: grid.step,
        region: options.region,
    })
}

struct Grid {
    cols: u32,
    rows: u32,
    step: u32,
    cells: Vec<Rgb>,
}

/// Nearest-pixel sampling: colours stay exact (no blending between neighbouring areas).
fn sample(image: &RgbaImage, side: u32) -> Grid {
    let (w, h) = image.dimensions();
    let step = w.max(h).div_ceil(side).max(1);
    let (cols, rows) = (w.div_ceil(step), h.div_ceil(step));
    let mut cells = Vec::with_capacity((cols * rows) as usize);
    for row in 0..rows {
        let y = (row * step + step / 2).min(h - 1);
        for col in 0..cols {
            let x = (col * step + step / 2).min(w - 1);
            cells.push(flatten(image.get_pixel(x, y).0));
        }
    }
    Grid {
        cols,
        rows,
        step,
        cells,
    }
}

/// Colours bucketed by 4 bits per channel, most frequent first: `(count, mean colour)`.
fn buckets<'a>(colors: impl Iterator<Item = &'a Rgb>) -> Vec<(u64, Rgb)> {
    let mut map: BTreeMap<u16, (u64, [u64; 3])> = BTreeMap::new();
    for c in colors {
        let key = (u16::from(c[0] >> 4) << 8) | (u16::from(c[1] >> 4) << 4) | u16::from(c[2] >> 4);
        let entry = map.entry(key).or_default();
        entry.0 += 1;
        for (sum, value) in entry.1.iter_mut().zip(c) {
            *sum += u64::from(*value);
        }
    }
    let mut out: Vec<(u64, Rgb)> = map
        .into_values()
        .map(|(n, sum)| (n, sum.map(|s| ((s + n / 2) / n) as u8)))
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    out
}

fn palette(colors: &[Rgb], k: usize) -> Vec<Swatch> {
    let mut picked: Vec<(u64, Rgb)> = Vec::new();
    for (count, color) in buckets(colors.iter()) {
        if let Some(entry) = picked.iter_mut().find(|e| distance(e.1, color) <= 24) {
            entry.0 += count;
        } else if picked.len() < k {
            picked.push((count, color));
        }
    }
    picked.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    picked
        .into_iter()
        .map(|(n, c)| Swatch {
            hex: hex(c),
            share: round4(n as f64 / colors.len() as f64),
        })
        .collect()
}

fn luminance(colors: &[Rgb]) -> (f64, f64) {
    let linear: Vec<f64> = (0..=255u32)
        .map(|v| {
            let s = f64::from(v) / 255.0;
            if s <= 0.040_45 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        })
        .collect();
    let of = |c: &Rgb| {
        0.2126 * linear[usize::from(c[0])]
            + 0.7152 * linear[usize::from(c[1])]
            + 0.0722 * linear[usize::from(c[2])]
    };
    let n = colors.len() as f64;
    let mean = colors.iter().map(of).sum::<f64>() / n;
    let variance = colors.iter().map(|c| (of(c) - mean).powi(2)).sum::<f64>() / n;
    (round4(mean), round4(variance.sqrt()))
}

/// Difference hash over a 9×8 grayscale reduction.
pub(crate) fn dhash(image: &RgbaImage) -> u64 {
    let (w, h) = image.dimensions();
    let mut gray = [[0u64; 9]; 8];
    for (row, line) in gray.iter_mut().enumerate() {
        for (col, value) in line.iter_mut().enumerate() {
            // Average of up to 16×16 samples of the cell.
            let mut sum = 0u64;
            for sy in 0..16u64 {
                let y = ((row as u64 * 16 + sy) * u64::from(h) / 128) as u32;
                for sx in 0..16u64 {
                    let x = ((col as u64 * 16 + sx) * u64::from(w) / 144) as u32;
                    let c = flatten(image.get_pixel(x.min(w - 1), y.min(h - 1)).0);
                    sum += u64::from(c[0]) * 299 + u64::from(c[1]) * 587 + u64::from(c[2]) * 114;
                }
            }
            *value = sum;
        }
    }
    gray.iter()
        .flat_map(|line| line.windows(2))
        .fold(0, |hash, pair| (hash << 1) | u64::from(pair[0] < pair[1]))
}

fn background(grid: &Grid) -> Rgb {
    let border = grid.cells.iter().enumerate().filter_map(|(i, c)| {
        let (x, y) = (i as u32 % grid.cols, i as u32 / grid.cols);
        (x == 0 || y == 0 || x == grid.cols - 1 || y == grid.rows - 1).then_some(c)
    });
    buckets(border).first().map_or([255, 255, 255], |b| b.1)
}

/// Bounding box in cells (inclusive), cell count and colour.
#[derive(Clone, Copy)]
pub(crate) struct Component {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
    pub cells: u32,
    pub color: Rgb,
}

/// 8-connected components of the cells for which `on` is true and neighbours satisfy `joined`.
pub(crate) fn components(
    cols: u32,
    rows: u32,
    on: impl Fn(usize) -> bool,
    joined: impl Fn(usize, usize) -> bool,
    color: impl Fn(&[usize]) -> Rgb,
) -> Vec<Component> {
    let total = (cols * rows) as usize;
    let mut seen = vec![false; total];
    let mut out = Vec::new();
    for start in 0..total {
        if seen[start] || !on(start) {
            continue;
        }
        seen[start] = true;
        let mut members = vec![start];
        let mut next = 0;
        while next < members.len() {
            let at = members[next];
            next += 1;
            let (x, y) = (at as u32 % cols, at as u32 / cols);
            for ny in y.saturating_sub(1)..=(y + 1).min(rows - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(cols - 1) {
                    let n = (ny * cols + nx) as usize;
                    if !seen[n] && on(n) && joined(at, n) {
                        seen[n] = true;
                        members.push(n);
                    }
                }
            }
        }
        let xs = members.iter().map(|&i| i as u32 % cols);
        let ys = members.iter().map(|&i| i as u32 / cols);
        out.push(Component {
            x0: xs.clone().min().unwrap_or(0),
            x1: xs.max().unwrap_or(0),
            y0: ys.clone().min().unwrap_or(0),
            y1: ys.max().unwrap_or(0),
            cells: members.len() as u32,
            color: color(&members),
        });
    }
    out
}

/// Joins boxes of similar colour that are at most two cells apart (letters of a line, dashes).
fn merge(mut list: Vec<Component>) -> Vec<Component> {
    const GAP: u32 = 2;
    let near = |a: &Component, b: &Component| {
        a.x0 <= b.x1 + GAP + 1
            && b.x0 <= a.x1 + GAP + 1
            && a.y0 <= b.y1 + GAP + 1
            && b.y0 <= a.y1 + GAP + 1
    };
    let mut i = 0;
    while i < list.len() {
        let mut j = i + 1;
        let mut grew = false;
        while j < list.len() {
            if distance(list[i].color, list[j].color) <= SIMILAR && near(&list[i], &list[j]) {
                let other = list.remove(j);
                let a = &mut list[i];
                a.x0 = a.x0.min(other.x0);
                a.y0 = a.y0.min(other.y0);
                a.x1 = a.x1.max(other.x1);
                a.y1 = a.y1.max(other.y1);
                a.cells += other.cells;
                grew = true;
            } else {
                j += 1;
            }
        }
        // A grown box may now reach boxes that were already rejected.
        if !grew {
            i += 1;
        }
    }
    list
}

fn blocks(
    grid: &Grid,
    background: Rgb,
    (width, height): (u32, u32),
    origin: (u32, u32),
    max: usize,
) -> (Vec<Block>, u32) {
    let mut found = components(
        grid.cols,
        grid.rows,
        |i| distance(grid.cells[i], background) > FOREGROUND,
        |a, b| distance(grid.cells[a], grid.cells[b]) <= SIMILAR,
        |members| {
            buckets(members.iter().map(|&i| &grid.cells[i]))
                .first()
                .map_or(background, |b| b.1)
        },
    );
    found.sort_by(|a, b| b.cells.cmp(&a.cells).then((a.y0, a.x0).cmp(&(b.y0, b.x0))));
    found.truncate(MAX_COMPONENTS);
    let mut merged = merge(found);
    merged.retain(|c| c.cells >= 2);
    let area = |c: &Component| u64::from(c.x1 - c.x0 + 1) * u64::from(c.y1 - c.y0 + 1);
    merged.sort_by(|a, b| area(b).cmp(&area(a)).then((a.y0, a.x0).cmp(&(b.y0, b.x0))));
    let count = merged.len() as u32;
    merged.truncate(max);
    let out = merged
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let x = c.x0 * grid.step;
            let y = c.y0 * grid.step;
            let w = ((c.x1 + 1) * grid.step).min(width) - x;
            let h = ((c.y1 + 1) * grid.step).min(height) - y;
            // Sorted by area: the last earlier box that contains this one is the smallest.
            let parent = merged[..i]
                .iter()
                .rposition(|p| p.x0 <= c.x0 && p.y0 <= c.y0 && p.x1 >= c.x1 && p.y1 >= c.y1)
                .map(|p| p as u32);
            Block {
                x: x + origin.0,
                y: y + origin.1,
                width: w,
                height: h,
                share: round4(f64::from(w) * f64::from(h) / (f64::from(width) * f64::from(height))),
                hex: hex(c.color),
                parent,
            }
        })
        .collect();
    (out, count)
}
