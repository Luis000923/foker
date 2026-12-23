//! Deterministic, local image analysis and comparison (ADR-060).
//!
//! Every input is treated as hostile: byte, pixel and decoder allocation limits are checked before
//! decoding, and malformed data returns a [`VisionError`]. Nothing here reads files or the network.

mod analyze;
mod compare;
mod decode;

pub use analyze::{Analysis, Block, Options, Swatch, analyze};
pub use compare::{CompareOptions, Comparison, compare};
pub use decode::{Limits, Region};

/// Version of the analysis algorithms. Bump it whenever the same bytes can produce different results,
/// so that persisted records are recomputed.
pub const ENGINE_VERSION: u32 = 1;

/// Why an image could not be processed.
#[derive(Debug, thiserror::Error)]
pub enum VisionError {
    /// A configured size limit was exceeded.
    #[error("image limit exceeded: {0}")]
    Limit(String),
    /// The format is not PNG, JPEG, GIF, WebP or BMP.
    #[error("unsupported image format")]
    Unsupported,
    /// The data could not be decoded.
    #[error("malformed image: {0}")]
    Malformed(String),
    /// Invalid options (for example a region outside the image).
    #[error("invalid option: {0}")]
    Invalid(String),
}
