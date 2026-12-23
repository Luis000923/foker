/** Static analysis: bounded and read-only. It never executes project code (measures do, see measure.ts). */
import type { EngineConfig } from '@foker/core';
import { contentHash } from './content-hash.js';
import { analyzeDependencies, unreferencedFiles } from './dependencies.js';
import { buildOutput, collect } from './files.js';
import { analyzeBundle, analyzeFrontend, IMAGE } from './frontend.js';
import { analyzeInfrastructure } from './infrastructure.js';
import { analyzeMarkup } from './markup.js';
import { isGenerated, isNoise } from './noise.js';
import { analyzeServer } from './server.js';
import { AREAS, type Area, type Finding, type Metrics, type Severity } from './types.js';

export interface AnalyzeOptions {
  areas?: readonly Area[];
  exclude?: readonly string[];
  secretGlobs: readonly string[];
  map?: EngineConfig;
  /** Listed findings; the counts never depend on it. */
  maxFindings?: number;
}

/** What could not be analysed, by the thresholds it makes incomplete. */
export interface Gaps {
  findings: boolean;
  images: boolean;
  bundle: boolean;
}

const MAX_FINDINGS = 1000;
const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export async function analyzePerformance(
  root: string,
  options: AnalyzeOptions,
): Promise<{ areas: Area[]; findings: Finding[]; metrics: Metrics; truncated: string[]; gaps: Gaps }> {
  const areas = AREAS.filter((a) => !options.areas?.length || options.areas.includes(a));
  const wants = (...list: Area[]) => list.some((a) => areas.includes(a));
  const scan = { exclude: options.exclude ?? [], secretGlobs: options.secretGlobs };
  const c = await collect(root, scan);
  const capped = c.truncated.length > 0;
  const all: Finding[] = [];
  const images = { count: 0, total_bytes: 0, largest_bytes: 0 };
  let bundle: Metrics['bundle'] = null;
  let bundleGap = false;
  if (wants('frontend')) {
    const front = await analyzeFrontend(c);
    all.push(...front.findings);
    for (const file of c.files)
      if (IMAGE.test(file.path) && !isNoise(file.path)) {
        images.count++;
        images.total_bytes += file.size;
        images.largest_bytes = Math.max(images.largest_bytes, file.size);
      }
    const output = await buildOutput(c.root, scan);
    if (output.cut) c.truncated.push('build output: only the first files were measured');
    const web = c.files.some((f) => /\.(html?|jsx|tsx|vue|svelte|astro)$/i.test(f.path) && !isNoise(f.path));
    const before = c.truncated.length;
    const built = await analyzeBundle(c.root, output.files, c.truncated, web);
    bundleGap = output.cut || c.truncated.length > before;
    all.push(...built.findings);
    bundle = built.bundle;
  }
  if (wants('backend', 'database')) all.push(...(await analyzeServer(c)));
  if (wants('infrastructure')) all.push(...(await analyzeInfrastructure(c)));
  if (wants('dependencies')) {
    all.push(...(await analyzeDependencies(c)));
    all.push(...(await unreferencedFiles(c, options.map ?? {})));
  }
  if (wants('seo', 'accessibility')) all.push(...(await analyzeMarkup(c)));
  const generated = new Map<string, boolean>();
  const kept: Finding[] = [];
  for (const f of all) {
    if (!areas.includes(f.area)) continue;
    // Bundle findings are about build output on purpose; everything else skips what is not the product.
    if (f.id !== 'PERF-FE-005') {
      if (isNoise(f.path)) continue;
      let skip = generated.get(f.path);
      if (skip === undefined) {
        const text = c.byPath.has(f.path) && !IMAGE.test(f.path) ? await c.read(f.path) : null;
        skip = text !== null && isGenerated(text);
        generated.set(f.path, skip);
      }
      if (skip) continue;
    }
    kept.push(f);
  }
  kept.sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      a.id.localeCompare(b.id) ||
      a.path.localeCompare(b.path) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  // Counted before the cap: a threshold sees every finding even when the list is cut.
  const count = (severity: Severity) => kept.filter((f) => f.severity === severity).length;
  const max = options.maxFindings ?? MAX_FINDINGS;
  if (kept.length > max) c.truncated.push(`only the first ${max} findings are listed`);
  // An error about a whole file is identified by that file's content.
  const contents = new Map<string, string>();
  for (const f of kept.slice(0, max)) {
    if (f.severity !== 'error' || f.fingerprint) continue;
    let hash = contents.get(f.path);
    if (hash === undefined) {
      hash = (await contentHash(c.root, f.path)) ?? '';
      contents.set(f.path, hash);
    }
    if (hash) f.fingerprint = hash;
  }
  const unread = [...c.unread].filter((path) => !isNoise(path));
  return {
    areas,
    findings: kept.slice(0, max),
    metrics: {
      findings: { error: count('error'), warning: count('warning'), info: count('info') },
      files_scanned: c.files.length,
      images,
      bundle,
    },
    truncated: c.truncated,
    gaps: { findings: capped || unread.length > 0, images: capped, bundle: bundleGap },
  };
}
