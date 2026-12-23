//! Behaviour of analysis and comparison over synthetic images.

use std::io::Cursor;

use foker_vision::{CompareOptions, Limits, Options, Region, VisionError, analyze, compare};
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::{Frame, ImageEncoder, ImageFormat, Rgba, RgbaImage};

const WHITE: [u8; 4] = [255, 255, 255, 255];
const RED: [u8; 4] = [200, 16, 32, 255];
const BLUE: [u8; 4] = [16, 64, 192, 255];

fn canvas(w: u32, h: u32, rects: &[(u32, u32, u32, u32, [u8; 4])]) -> RgbaImage {
    let mut image = RgbaImage::from_pixel(w, h, Rgba(WHITE));
    for &(x, y, rw, rh, color) in rects {
        for py in y..y + rh {
            for px in x..x + rw {
                image.put_pixel(px, py, Rgba(color));
            }
        }
    }
    image
}

fn encode(image: &RgbaImage, format: ImageFormat) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, format).unwrap();
    out.into_inner()
}

fn page() -> Vec<u8> {
    // Header bar, one card and one button inside the card.
    encode(
        &canvas(
            640,
            480,
            &[
                (0, 0, 640, 64, BLUE),
                (64, 128, 320, 256, [224, 224, 224, 255]),
                (96, 320, 128, 32, RED),
            ],
        ),
        ImageFormat::Png,
    )
}

#[test]
fn describes_dimensions_palette_background_and_blocks() {
    let a = analyze(&page(), Options::default()).unwrap();
    assert_eq!((a.format, a.width, a.height), ("png", 640, 480));
    assert!(!a.alpha && !a.animated && !a.has_gps);
    assert_eq!(a.orientation, 1);
    assert_eq!(a.background, "#ffffff");
    assert_eq!(a.palette[0].hex, "#ffffff");
    let hexes: Vec<&str> = a.palette.iter().map(|s| s.hex.as_str()).collect();
    assert!(
        hexes.contains(&"#1040c0") && hexes.contains(&"#c81020"),
        "{hexes:?}"
    );
    assert_eq!(a.block_count, 3);
    let boxes: Vec<(u32, u32, u32, u32, &str)> = a
        .blocks
        .iter()
        .map(|b| (b.x, b.y, b.width, b.height, b.hex.as_str()))
        .collect();
    assert_eq!(
        boxes,
        [
            (64, 128, 320, 256, "#e0e0e0"),
            (0, 0, 640, 64, "#1040c0"),
            (96, 320, 128, 32, "#c81020"),
        ]
    );
    // Hierarchy: the button is inside the card.
    assert_eq!(a.blocks[2].parent, Some(0));
    assert!(a.luminance > 0.5 && a.contrast > 0.1);
}

#[test]
fn results_are_deterministic_and_lists_bounded() {
    let bytes = page();
    let options = Options {
        colors: 2,
        blocks: 1,
        ..Options::default()
    };
    let a = analyze(&bytes, options).unwrap();
    let b = analyze(&bytes, options).unwrap();
    assert_eq!((a.palette.len(), a.blocks.len(), a.block_count), (2, 1, 3));
    assert_eq!(
        (a.dhash.clone(), a.palette, a.blocks),
        (b.dhash, b.palette, b.blocks)
    );
}

#[test]
fn region_limits_the_analysis_and_keeps_image_coordinates() {
    let options = Options {
        region: Some(Region {
            x: 64,
            y: 128,
            width: 320,
            height: 256,
        }),
        ..Options::default()
    };
    let a = analyze(&page(), options).unwrap();
    assert_eq!(a.background, "#e0e0e0");
    assert_eq!((a.blocks[0].x, a.blocks[0].y), (96, 320));
    assert!(a.palette.iter().all(|s| s.hex != "#1040c0"));
    let outside = Options {
        region: Some(Region {
            x: 600,
            y: 0,
            width: 100,
            height: 10,
        }),
        ..Options::default()
    };
    assert!(matches!(
        analyze(&page(), outside),
        Err(VisionError::Invalid(_))
    ));
}

#[test]
fn reads_every_supported_format() {
    let image = canvas(40, 20, &[(0, 0, 20, 20, RED)]);
    for (format, name) in [
        (ImageFormat::Gif, "gif"),
        (ImageFormat::Bmp, "bmp"),
        (ImageFormat::WebP, "webp"),
    ] {
        let a = analyze(&encode(&image, format), Options::default()).unwrap();
        assert_eq!(
            (a.format, a.width, a.height, a.animated),
            (name, 40, 20, false)
        );
    }
}

#[test]
fn detects_alpha_and_animation() {
    let clear = canvas(8, 8, &[(0, 0, 4, 4, [0, 0, 0, 0])]);
    assert!(
        analyze(&encode(&clear, ImageFormat::Png), Options::default())
            .unwrap()
            .alpha
    );
    let mut gif = Vec::new();
    {
        let mut encoder = GifEncoder::new(&mut gif);
        for color in [RED, BLUE] {
            encoder
                .encode_frame(Frame::new(canvas(8, 8, &[(0, 0, 8, 8, color)])))
                .unwrap();
        }
    }
    assert!(analyze(&gif, Options::default()).unwrap().animated);
}

#[test]
fn applies_exif_orientation_and_reports_gps_without_coordinates() {
    // Little-endian TIFF with Orientation = 6 and a GPS IFD pointer.
    let mut exif = b"II*\0\x08\0\0\0\x02\0".to_vec();
    exif.extend_from_slice(b"\x12\x01\x03\0\x01\0\0\0\x06\0\0\0");
    exif.extend_from_slice(b"\x25\x88\x04\0\x01\0\0\0\x00\0\0\0");
    exif.extend_from_slice(b"\0\0\0\0");
    let image = image::DynamicImage::ImageRgba8(canvas(32, 16, &[])).to_rgb8();
    let mut jpeg = Vec::new();
    let mut encoder = JpegEncoder::new(&mut jpeg);
    encoder.set_exif_metadata(exif).unwrap();
    encoder
        .write_image(&image, 32, 16, image::ExtendedColorType::Rgb8)
        .unwrap();
    let a = analyze(&jpeg, Options::default()).unwrap();
    assert_eq!((a.format, a.width, a.height), ("jpeg", 16, 32));
    assert_eq!((a.orientation, a.has_gps), (6, true));
}

#[test]
fn rejects_oversized_malformed_and_unknown_input() {
    let limits = |max_bytes, max_pixels| Options {
        limits: Limits {
            max_bytes,
            max_pixels,
        },
        ..Options::default()
    };
    assert!(matches!(
        analyze(&page(), limits(10, 1_000_000)),
        Err(VisionError::Limit(_))
    ));
    assert!(matches!(
        analyze(&page(), limits(1 << 20, 1000)),
        Err(VisionError::Limit(_))
    ));
    // Decompression bomb: a PNG header announcing 60000×60000 pixels.
    let mut bomb = encode(&canvas(1, 1, &[]), ImageFormat::Png);
    bomb[16..20].copy_from_slice(&60_000u32.to_be_bytes());
    bomb[20..24].copy_from_slice(&60_000u32.to_be_bytes());
    let mut crc = !0u32;
    for byte in &bomb[12..29] {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xEDB8_8320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    bomb[29..33].copy_from_slice(&(!crc).to_be_bytes());
    assert!(analyze(&bomb, Options::default()).is_err());
    assert!(matches!(
        analyze(b"plain text", Options::default()),
        Err(VisionError::Unsupported)
    ));
    assert!(analyze(b"", Options::default()).is_err());
}

#[test]
fn truncated_and_corrupted_files_never_panic() {
    let image = canvas(24, 24, &[(2, 2, 10, 10, RED)]);
    for format in [
        ImageFormat::Png,
        ImageFormat::Jpeg,
        ImageFormat::Gif,
        ImageFormat::Bmp,
        ImageFormat::WebP,
    ] {
        let mut bytes = Vec::new();
        if format == ImageFormat::Jpeg {
            let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
            JpegEncoder::new(&mut bytes)
                .write_image(&rgb, 24, 24, image::ExtendedColorType::Rgb8)
                .unwrap();
        } else {
            bytes = encode(&image, format);
        }
        for cut in 0..bytes.len().min(96) {
            let _ = analyze(&bytes[..cut], Options::default());
        }
        for at in (0..bytes.len()).step_by(7) {
            let mut broken = bytes.clone();
            broken[at] ^= 0xA5;
            let _ = analyze(&broken, Options::default());
        }
    }
}

#[test]
fn compares_identical_changed_and_resized_images() {
    let reference = page();
    let options = CompareOptions {
        diff: true,
        ..CompareOptions::default()
    };
    let same = compare(&reference, &reference, options).unwrap();
    assert_eq!(
        (same.changed_ratio, same.mean_delta, same.dhash_distance),
        (0.0, 0.0, 0)
    );
    assert!(same.regions.is_empty() && !same.size_mismatch);

    let moved = encode(
        &canvas(
            640,
            480,
            &[
                (0, 0, 640, 64, BLUE),
                (64, 128, 320, 256, [224, 224, 224, 255]),
                (224, 320, 128, 32, RED),
            ],
        ),
        ImageFormat::Png,
    );
    let changed = compare(&reference, &moved, options).unwrap();
    assert!((changed.changed_ratio - 8192.0 / 307_200.0).abs() < 1e-9);
    assert_eq!(changed.regions.len(), 1);
    assert_eq!(
        changed.regions[0],
        Region {
            x: 96,
            y: 320,
            width: 256,
            height: 32
        }
    );
    let diff = analyze(changed.diff_png.as_deref().unwrap(), Options::default()).unwrap();
    assert_eq!((diff.width, diff.height), (640, 480));

    let small = encode(&canvas(320, 480, &[]), ImageFormat::Png);
    let resized = compare(&reference, &small, CompareOptions::default()).unwrap();
    assert!(resized.size_mismatch && resized.changed_ratio >= 0.5);
    assert!(resized.diff_png.is_none());
}

#[test]
fn tolerance_ignores_small_differences() {
    let a = encode(&canvas(16, 16, &[]), ImageFormat::Png);
    let b = encode(
        &canvas(16, 16, &[(0, 0, 16, 16, [245, 245, 245, 255])]),
        ImageFormat::Png,
    );
    assert_eq!(
        compare(&a, &b, CompareOptions::default())
            .unwrap()
            .changed_ratio,
        0.0
    );
    let strict = CompareOptions {
        tolerance: 0,
        ..CompareOptions::default()
    };
    assert_eq!(compare(&a, &b, strict).unwrap().changed_ratio, 1.0);
}

#[test]
fn transparency_and_extra_frames_are_differences() {
    let white = encode(&canvas(16, 16, &[]), ImageFormat::Png);
    let clear = encode(
        &canvas(16, 16, &[(0, 0, 16, 16, [0, 0, 0, 0])]),
        ImageFormat::Png,
    );
    assert_eq!(
        compare(&white, &clear, CompareOptions::default())
            .unwrap()
            .changed_ratio,
        1.0
    );
    let gif = |colors: &[[u8; 4]]| {
        let mut out = Vec::new();
        let mut encoder = GifEncoder::new(&mut out);
        for &color in colors {
            let frame = Frame::new(canvas(8, 8, &[(0, 0, 8, 8, color)]));
            encoder.encode_frame(frame).unwrap();
        }
        drop(encoder);
        out
    };
    let c = compare(&gif(&[RED]), &gif(&[RED, BLUE]), CompareOptions::default()).unwrap();
    assert_eq!((c.frames, c.changed_ratio), ((1, 2), 0.0));
}

#[test]
fn a_cut_jpeg_is_an_error_not_a_grey_picture() {
    let image = image::DynamicImage::ImageRgba8(canvas(64, 64, &[(8, 8, 32, 32, RED)])).to_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .write_image(&image, 64, 64, image::ExtendedColorType::Rgb8)
        .unwrap();
    assert!(analyze(&jpeg, Options::default()).is_ok());
    for cut in [jpeg.len() - 2, jpeg.len() * 3 / 4] {
        let result = analyze(&jpeg[..cut], Options::default());
        assert!(matches!(result, Err(VisionError::Malformed(_))), "{cut}");
    }
}

#[test]
fn stray_bytes_in_a_jpeg_header_are_not_reported_as_a_cut_file() {
    let image = image::DynamicImage::ImageRgba8(canvas(16, 16, &[])).to_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .write_image(&image, 16, 16, image::ExtendedColorType::Rgb8)
        .unwrap();
    jpeg.splice(2..2, [0u8; 4]);
    let error = analyze(&jpeg, Options::default()).unwrap_err().to_string();
    assert!(!error.contains("truncated"), "{error}");
}

#[test]
fn a_sixteen_bit_image_cannot_exceed_the_allocation_ceiling() {
    // 6000×6000 RGBA16 is 288 MB decoded: refused from the header, before any pixel is read.
    let mut png = Vec::new();
    let pixel = image::ImageBuffer::<image::Rgba<u16>, Vec<u16>>::new(1, 1);
    image::DynamicImage::ImageRgba16(pixel)
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .unwrap();
    png[16..20].copy_from_slice(&6000u32.to_be_bytes());
    png[20..24].copy_from_slice(&6000u32.to_be_bytes());
    let crc = crc32(&png[12..29]);
    png[29..33].copy_from_slice(&crc.to_be_bytes());
    assert!(matches!(
        analyze(&png, Options::default()),
        Err(VisionError::Limit(_))
    ));
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xEDB8_8320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}
