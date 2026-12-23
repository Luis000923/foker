import type { AnalyzeImageOptions, CompareImagesOptions, ImageAnalysis, ImageComparison } from '../binding.cjs';
import { FokerError } from './errors.js';
import { native } from './index.js';

export type {
  AnalyzeImageOptions,
  CompareImagesOptions,
  ImageAnalysis,
  ImageBlock,
  ImageComparison,
  ImageRegion,
  ImageSize,
  ImageSwatch,
} from '../binding.cjs';

async function call<T>(run: (() => Promise<T>) | undefined): Promise<T> {
  if (!run) throw new FokerError('FKR-INT-002', 'El addon nativo no incluye el análisis de imágenes. Reinstala Foker.');
  try {
    return await run();
  } catch (error) {
    throw FokerError.fromNative(error);
  }
}

/** Structured description of an encoded image (ADR-060). Decoding and analysis run off the main thread. */
export function analyzeImage(bytes: Buffer, options?: AnalyzeImageOptions): Promise<ImageAnalysis> {
  const run = native().analyzeImage;
  return call(run && (() => run(bytes, options ?? null)));
}

/** Pixel comparison of two encoded images (ADR-060). */
export function compareImages(
  reference: Buffer,
  actual: Buffer,
  options?: CompareImagesOptions,
): Promise<ImageComparison> {
  const run = native().compareImages;
  return call(run && (() => run(reference, actual, options ?? null)));
}
