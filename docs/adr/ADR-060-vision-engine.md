# ADR-060 · Vision Engine: local, reusable visual knowledge

- **Status**: Proposed (issue #25).
- **Extends**: ADR-003 (napi-rs), ADR-021 (native contract), ADR-009 (security model), ADR-054 (continuity).
- **Guide**: [docs/vision.md](../vision.md)

## Context

Agents re-read the same screenshots and design references in every task and session. Each read costs image
tokens, and what one agent understood is lost for the next one. Foker needs facts it can extract
deterministically, a place to keep what a multimodal model saw, and a way to compare a result with its
reference, without calling a model or the network.

## Decision

1. **New crate `foker-vision`** holds decoding, analysis and comparison. It has no dependency on the other
   crates; `foker-napi` only converts types.
2. **Additive native contract** (`NATIVE_API` stays 1): `analyzeImage(bytes, options)` and
   `compareImages(a, b, options)`, both off the Node main thread. Errors are `FKR-INP-001`.
3. **Dependency**: `image` 0.25 with `default-features = false` and only `png`, `jpeg`, `gif`, `webp`,
   `bmp`. All decoders are pure Rust, so the five published targets cross-compile without system libraries.
   No `unsafe` in Foker code. The Linux x64 addon grows from 10.2 MB to 11.6 MB.
4. **Hostile input**: encoded bytes (20 MiB, ceiling 64), pixels (40 M, ceiling 100 M), side length and
   decoded buffer (256 MiB) are limited before decoding. Malformed data, including a JPEG without its end
   marker, is an error, never a panic and never a partial result. Text is bounded before redaction, and the
   redaction rules run in linear time.
5. **Cache format `foker.vision/1`** under `.foker/vision/`: `index.json` (paths) and
   `records/<blake3>.json` (one per content, without paths). The engine version is part of the key. Size and
   modification and change times are the fast path; the content hash decides. The index is disposable; records
   with notes are not, and are only removed on request. The index remembers which path has a note, so records
   are read only for new or changed images, or when the index has to be rebuilt.
6. **Provider-neutral notes**: `foker vision note` stores what a host saw, bound to the content hash. A
   changed image makes the note stale; a moved one keeps it.
7. **OCR is optional**: only a local `tesseract` found on an absolute `PATH` entry outside the project, run
   through the shared check runner with a timeout on a private copy of the image.
8. **No new MCP tools.** Agents use the CLI.

## Privacy and security

- Paths in `policy.secret_globs` are never read; links are not followed; images are never modified.
- EXIF GPS is reported as a flag. Coordinates are never extracted.
- OCR text, SVG text and notes are redacted with the shared secret catalog and marked as untrusted data.
  Redaction is pattern matching: a secret that OCR misreads or that has an unknown format is not detected.
- SVG is scanned linearly: no DTD or entity expansion, no external reference, no execution.
- `.foker/` is ignored by Git in projects created by Foker. Records may describe sensitive screens: do not
  commit them without reviewing them.

## Consequences

- Issue #25 is met only in part: styles and semantics need a host model through `note`, and nothing has been
  measured with real models.
- The text record is much smaller than the image, but it does not replace seeing it: it holds no semantics
  until a note is stored. Accuracy with real models has not been measured.
- Block edges are accurate to the sampling step (`precision`), and thin lines can be missed.
- A change to the algorithms must bump `ENGINE_VERSION` (crate) and `VISION_ENGINE` (TypeScript); a test
  keeps them equal. Records of another version are recomputed and keep their notes.

## Alternatives considered

- **Model-generated descriptions inside Foker**: rejected; needs keys, network and provider coupling.
- **libvips or OpenCV**: rejected; native system libraries break the napi cross builds.
- **Analysis in TypeScript**: rejected; decoding large images blocks the event loop and needs npm
  decoders.
