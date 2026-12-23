import { posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type Collection, imageSize, LIMITS, readBytes, readHead } from './files.js';
import { finding, RULES } from './finding.js';
import { isNoise } from './noise.js';
import { HTML_RAW, lineAt, markupTags, mask, scanTags, type Tag } from './scan.js';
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
    const entry = c.byPath.get(posix.normalize(path));
    if (!entry || !IMAGE.test(entry.path)) continue;
    const head = await readHead(c.root, entry.path, 256 * KB);
    const size = head ? imageSize(head) : null;
    return { path: entry.path, size };
  }
  return null;
}

/** Declarations (and at-rules) that can change the box of an image, directly or through its container. */
const SIZING =
  /(^|[{;\s"'])(-[a-z]+-)?((min-|max-)?(width|height|inline-size|block-size)|aspect-ratio|display|flex[a-z-]*|grid[a-z-]*|columns?|all)\s*:|@import|\\/i;

/** Content of every `<style>` element of a page. */
function styleBlocks(text: string, all: Tag[]): string[] {
  return all
    .filter((t) => t.name.toLowerCase() === 'style' && !t.selfClosing)
    .map((t) => {
      const close = text.indexOf('</', t.end);
      return text.slice(t.end, close < 0 ? text.length : close);
    });
}

/**
 * True only when nothing can size an image of this page, so adding the intrinsic `width` and `height` cannot
 * change the layout: a complete static document, no script, and no inline, internal or linked style that sizes
 * or lays out anything. Every doubt (template syntax, remote or unreadable stylesheet) answers false.
 */
export async function intrinsicSizeIsSafe(c: Collection, path: string, text: string): Promise<boolean> {
  if (!/\.html?$/i.test(path) || !/<!doctype\s+html/i.test(text.slice(0, 2000))) return false;
  if (/\{\{|\{%|<%|<\?/.test(text)) return false;
  const { tags: all, broken } = scanTags(text, { raw: HTML_RAW });
  if (broken || !all.some((t) => t.name.toLowerCase() === 'html')) return false;
  if (all.some((t) => ['script', 'base', 'picture'].includes(t.name.toLowerCase()))) return false;
  if (all.some((t) => SIZING.test(t.attrs.get('style') ?? ''))) return false;
  if (styleBlocks(text, all).some((css) => SIZING.test(css))) return false;
  for (const link of all.filter((t) => t.name.toLowerCase() === 'link')) {
    if (!/stylesheet/i.test(link.attrs.get('rel') ?? '')) continue;
    const href = (link.attrs.get('href') ?? '').split(/[?#]/)[0] as string;
    if (!href || /^([a-z]+:|\/\/)/i.test(href)) return false;
    const target = posix.normalize(href.startsWith('/') ? href.slice(1) : posix.join(posix.dirname(path), href));
    const css = c.byPath.has(target) ? await c.read(target) : null;
    if (css === null || SIZING.test(css)) return false;
  }
  return true;
}

/** `@font-face` blocks without `font-display`; offsets point at the opening brace. */
export function fontFaceWithoutDisplay(css: string): number[] {
  const masked = mask(css, false);
  const out: number[] = [];
  for (const m of masked.matchAll(/@font-face\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const block = masked.slice(open, open + 5000);
    const close = block.indexOf('}');
    if (close >= 0 && !/font-display\s*:/.test(block.slice(0, close))) out.push(open);
  }
  return out;
}

const SERVED = /(^|\/)(public|static|www|wwwroot)\//;

export async function analyzeFrontend(c: Collection): Promise<{ findings: Finding[]; images: Metrics['images'] }> {
  const findings: Finding[] = [];
  const images = { count: 0, total_bytes: 0, largest_bytes: 0 };
  /** Images a real page or component shows: only those (or served folders) can be errors. */
  const referenced = new Set<string>();
  const heavy: Finding[] = [];
  const fonts: string[] = [];
  for (const file of c.files) {
    if (IMAGE.test(file.path)) {
      images.count++;
      images.total_bytes += file.size;
      images.largest_bytes = Math.max(images.largest_bytes, file.size);
      const evidence = `${Math.round(file.size / KB)} KB`;
      if (file.size > 200 * KB) heavy.push(finding(RULES.heavyImage, { path: file.path, evidence }));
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
    const all = markupTags(file.path, text);
    const safe = await intrinsicSizeIsSafe(c, file.path, text);
    const headEnd = /\.(html?|astro)$/i.test(file.path) ? text.search(/<\/head\s*>/i) : -1;
    for (const tag of all) {
      const line = () => lineAt(text, tag.index);
      if (tag.name.toLowerCase() === 'img') {
        const src = tag.attrs.get('src');
        const image = src ? await resolveImage(c, file.path, src) : null;
        if (image && /\.(html?|jsx|tsx)$/i.test(file.path) && !isNoise(file.path)) referenced.add(image.path);
        if (tag.spread) continue;
        const evidence = text.slice(tag.index, tag.end);
        if (!tag.attrs.has('width') && !tag.attrs.has('height') && !tag.attrs.has('fill')) {
          const fixable = safe && !!image?.size && !['style', 'sizes', 'srcset'].some((a) => tag.attrs.has(a));
          findings.push(finding(RULES.imageSize, { path: file.path, line: line(), evidence, auto_fixable: fixable }));
        }
        if (!tag.attrs.has('loading'))
          findings.push(finding(RULES.imageLoading, { path: file.path, line: line(), evidence }));
      }
      if (
        tag.name.toLowerCase() === 'script' &&
        headEnd >= 0 &&
        tag.index < headEnd &&
        tag.attrs.has('src') &&
        !['async', 'defer'].some((a) => tag.attrs.has(a)) &&
        tag.attrs.get('type') !== 'module'
      )
        findings.push(
          finding(RULES.blockingScript, { path: file.path, line: line(), evidence: text.slice(tag.index, tag.end) }),
        );
    }
  }
  for (const f of heavy) {
    const size = c.byPath.get(f.path)?.size ?? 0;
    if (size > 1024 * KB && (SERVED.test(f.path) || referenced.has(f.path))) f.severity = 'error';
  }
  return { findings: [...heavy, ...findings], images };
}

/** Sizes of the built JavaScript and CSS, raw and gzip. */
export async function analyzeBundle(
  root: string,
  paths: string[],
  truncated: string[],
  /** A large bundle is an error only when the project has a web page to serve it to. */
  web = true,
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
          ...(web && gzip > 500 * KB ? { severity: 'error' as const } : {}),
        }),
      );
  }
  return { findings, bundle: bundle.files ? bundle : null };
}
