/** What an image probably is, from its path and shape. A heuristic: the reason says which rule matched. */
import type { VisionAnalysis, VisionCategory } from '@foker/schemas';

export interface Classification {
  category: VisionCategory;
  reason: string;
}

const SCREENS = new Set(
  [
    '320x568',
    '360x640',
    '360x800',
    '375x667',
    '375x812',
    '390x844',
    '414x896',
    '430x932',
    '768x1024',
    '1280x720',
    '1280x800',
    '1366x768',
    '1440x900',
    '1536x864',
    '1600x900',
    '1920x1080',
    '2560x1440',
    '2880x1800',
    '3840x2160',
  ].flatMap((size) => {
    const [w, h] = size.split('x').map(Number) as [number, number];
    return [size, `${2 * w}x${2 * h}`, `${3 * w}x${3 * h}`];
  }),
);

const BY_PATH: [VisionCategory, RegExp][] = [
  ['icon', /(^|[/_.-])(icons?|logo|favicon|sprite)([/_.-]|$)/i],
  ['screenshot', /(screen[-_ ]?shots?|captura|snapshots?)/i],
  ['design-reference', /(^|[/_.-])(design|mockups?|wireframes?|prototype|references?|figma)([/_.-]|$)/i],
  ['diagram', /(diagrams?|architecture|flow[-_ ]?chart|sequence|uml|schema)/i],
  ['photo', /(^|[/_.-])(photos?|photography)([/_.-]|$)/i],
];

export function classify(
  id: string,
  analysis?: Pick<VisionAnalysis, 'width' | 'height' | 'format' | 'palette'>,
): Classification {
  for (const [category, pattern] of BY_PATH)
    if (pattern.test(id)) return { category, reason: `path matches ${category}` };
  if (!analysis) return { category: 'graphic', reason: 'vector file, no path rule' };
  const { width, height, format, palette } = analysis;
  if (width <= 256 && height <= 256) return { category: 'icon', reason: 'both sides ≤ 256 px' };
  if (SCREENS.has(`${width}x${height}`)) return { category: 'screenshot', reason: 'common screen size' };
  if (format === 'jpeg' && (palette[0]?.share ?? 1) < 0.35)
    return { category: 'photo', reason: 'JPEG without a dominant colour' };
  return { category: 'graphic', reason: 'no rule matched' };
}
