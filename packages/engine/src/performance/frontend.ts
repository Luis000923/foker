import { posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type Collection, imageSize, LIMITS, readBytes, readHead } from './files.js';
import { finding, RULES } from './finding.js';
import { lineAt, mask, stripMarkupComments, tags } from './scan.js';
import type { Finding, Metrics } from './types.js';

export const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?)$/i;
export const MARKUP = /\.(html?|jsx|tsx|vue|svelte|astro)$/i;
export const STYLE = /\.(css|scss|sass|less)$/i;
export const SCRIPT = /\.(m?[jt]sx?|cjs|cts|vue|svelte|astro)$/i;
const KB = 1024;

/** Project file referenced by an `<img src>`: relative to the page, or from the root or `public/`. */
export async function resolveImage(c: Collection, page: string, src: string) {
  if (/^([a-z]+:|\/\/|#)/i.test(src) || src.includes('{')) return null;
  const clean = src.split(/[?#]/)[0] ?? '';
  const options = clean.startsWith('/')
    ? [clean.slice(1), `public${clean}`, `static${clean}`]
    : [posix.join(posix.dirname(page), clean)];
  for (const path of options) {
    const entry = c.files.find((f) => f.path === posix.normalize(path));
    if (!entry || !IMAGE.test(entry.path)) continue;
    const head = await readHead(c.root, entry.path, 256 * KB);
    const size = head ? imageSize(head) : null;
    return { path: entry.path, size };
  }
  return null;
}

/** True when a stylesheet sizes images: width/height attributes could then distort them. */
export async function stylesSizeImages(c: Collection): Promise<boolean> {
  for (const file of c.files) {
    if (!STYLE.test(file.path) && !MARKUP.test(file.path)) continue;
    const text = await c.read(file.path);
    if (!text) continue;
    for (const m of text.matchAll(/(^|[\s,>+~}])img\b[^{};<>]{0,100}\{([^}]{0,600})\}/gi))
      if (/\b(max-)?(width|height|inline-size)\s*:/i.test(m[2] ?? '')) return true;
  }
  return false;
}

/** `@font-face` blocks without `font-display`; offsets point at the opening brace. */
export function fontFaceWithoutDisplay(css: string): number[] {
  const masked = mask(css, false);
  const out: number[] = [];
  for (const m of masked.matchAll(/@font-face\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = masked.indexOf('}', open);
    if (close >= 0 && !/font-display\s*:/.test(masked.slice(open, close))) out.push(open);
  }
  return out;
}

export async function analyzeFrontend(c: Collection): Promise<{ findings: Finding[]; images: Metrics['images'] }> {
  const findings: Finding[] = [];
  const images = { count: 0, total_bytes: 0, largest_bytes: 0 };
  const sizesFromCss = await stylesSizeImages(c);
  const fonts: string[] = [];
  for (const file of c.files) {
    if (IMAGE.test(file.path)) {
      images.count++;
      images.total_bytes += file.size;
      images.largest_bytes = Math.max(images.largest_bytes, file.size);
      const evidence = `${Math.round(file.size / KB)} KB`;
      if (file.size > 200 * KB)
        findings.push(
          finding(RULES.heavyImage, {
            path: file.path,
            evidence,
            ...(file.size > 1024 * KB ? { severity: 'error' as const } : {}),
          }),
        );
      if (file.size > 100 * KB && /\.(png|jpe?g|gif|bmp|tiff?)$/i.test(file.path))
        findings.push(finding(RULES.legacyImage, { path: file.path, evidence }));
    }
    if (/\.(ttf|otf|eot|woff2?)$/i.test(file.path)) fonts.push(file.path);
  }
  const legacy = fonts.filter((f) => /\.(ttf|otf|eot)$/i.test(f));
  if (fonts.length > 6 || legacy.length)
    findings.push(
      finding(RULES.fontFiles, {
        path: legacy[0] ?? (fonts[0] as string),
        evidence: `${fonts.length} font files, ${legacy.length} in TTF/OTF/EOT`,
      }),
    );
  for (const file of c.files) {
    const markup = MARKUP.test(file.path);
    const style = STYLE.test(file.path);
    const script = SCRIPT.test(file.path);
    if (!markup && !style && !script) continue;
    const text = await c.read(file.path);
    if (text === null) continue;
    if (style || /<style[\s>]/i.test(text))
      for (const at of fontFaceWithoutDisplay(text))
        findings.push(
          finding(RULES.fontDisplay, {
            path: file.path,
            line: lineAt(text, at),
            evidence: '@font-face',
            auto_fixable: /\.css$/i.test(file.path),
          }),
        );
    if (script)
      for (const m of mask(text, false).matchAll(
        /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)['"](lodash|moment)['"]/g,
      ))
        findings.push(
          finding(RULES.wholeLibrary, { path: file.path, line: lineAt(text, m.index), evidence: m[1] as string }),
        );
    if (!markup) continue;
    const clean = stripMarkupComments(text);
    const all = tags(clean);
    const head = /\.(html?|astro)$/i.test(file.path) ? clean.search(/<\/head\s*>/i) : -1;
    for (const tag of all) {
      const line = () => lineAt(clean, tag.index);
      if (tag.name === 'img' && !tag.spread) {
        const evidence = clean.slice(tag.index, tag.end);
        if (!tag.attrs.has('width') && !tag.attrs.has('height') && !tag.attrs.has('fill')) {
          const src = tag.attrs.get('src');
          const image = src ? await resolveImage(c, file.path, src) : null;
          const fixable =
            /\.html?$/i.test(file.path) &&
            !sizesFromCss &&
            !!image?.size &&
            !['style', 'class', 'sizes', 'srcset'].some((a) => tag.attrs.has(a));
          findings.push(finding(RULES.imageSize, { path: file.path, line: line(), evidence, auto_fixable: fixable }));
        }
        if (!tag.attrs.has('loading'))
          findings.push(finding(RULES.imageLoading, { path: file.path, line: line(), evidence }));
      }
      if (
        tag.name === 'script' &&
        head >= 0 &&
        tag.index < head &&
        tag.attrs.has('src') &&
        !['async', 'defer'].some((a) => tag.attrs.has(a)) &&
        tag.attrs.get('type') !== 'module'
      )
        findings.push(
          finding(RULES.blockingScript, { path: file.path, line: line(), evidence: clean.slice(tag.index, tag.end) }),
        );
    }
  }
  return { findings, images };
}

/** Sizes of the built JavaScript and CSS, raw and gzip. */
export async function analyzeBundle(
  root: string,
  paths: string[],
  truncated: string[],
): Promise<{ findings: Finding[]; bundle: Metrics['bundle'] }> {
  const findings: Finding[] = [];
  const bundle = { files: 0, raw_bytes: 0, gzip_bytes: 0, largest_gzip_bytes: 0 };
  for (const path of paths) {
    const bytes = await readBytes(root, path, LIMITS.bundleBytes);
    if (!bytes) {
      truncated.push(`${path}: bundle not measured (over ${LIMITS.bundleBytes} bytes or unreadable)`);
      continue;
    }
    const gzip = gzipSync(bytes).length;
    bundle.files++;
    bundle.raw_bytes += bytes.length;
    bundle.gzip_bytes += gzip;
    bundle.largest_gzip_bytes = Math.max(bundle.largest_gzip_bytes, gzip);
    if (gzip > 170 * KB)
      findings.push(
        finding(RULES.bundle, {
          path,
          evidence: `${Math.round(bytes.length / KB)} KB raw, ${Math.round(gzip / KB)} KB gzip`,
          ...(gzip > 500 * KB ? { severity: 'error' as const } : {}),
        }),
      );
  }
  return { findings, bundle: bundle.files ? bundle : null };
}
