/** Static analysis: bounded and read-only. It never executes project code (measures do, see measure.ts). */
import type { EngineConfig } from '@foker/core';
import { analyzeDependencies, unreferencedFiles } from './dependencies.js';
import { buildOutput, collect } from './files.js';
import { analyzeBundle, analyzeFrontend } from './frontend.js';
import { analyzeInfrastructure } from './infrastructure.js';
import { analyzeMarkup } from './markup.js';
import { analyzeServer } from './server.js';
import { AREAS, type Area, type Finding, type Metrics, type Severity } from './types.js';

export interface AnalyzeOptions {
  areas?: readonly Area[];
  exclude?: readonly string[];
  secretGlobs: readonly string[];
  map?: EngineConfig;
}

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export async function analyzePerformance(
  root: string,
  options: AnalyzeOptions,
): Promise<{ areas: Area[]; findings: Finding[]; metrics: Metrics; truncated: string[] }> {
  const areas = AREAS.filter((a) => !options.areas?.length || options.areas.includes(a));
  const wants = (...list: Area[]) => list.some((a) => areas.includes(a));
  const scan = { exclude: options.exclude ?? [], secretGlobs: options.secretGlobs };
  const c = await collect(root, scan);
  const all: Finding[] = [];
  let images = { count: 0, total_bytes: 0, largest_bytes: 0 };
  let bundle: Metrics['bundle'] = null;
  if (wants('frontend')) {
    const front = await analyzeFrontend(c);
    all.push(...front.findings);
    images = front.images;
    const output = await buildOutput(c.root, scan);
    if (output.cut) c.truncated.push('build output: only the first files were measured');
    const built = await analyzeBundle(c.root, output.files, c.truncated);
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
  const findings = all
    .filter((f) => areas.includes(f.area))
    .sort(
      (a, b) =>
        RANK[a.severity] - RANK[b.severity] ||
        a.id.localeCompare(b.id) ||
        a.path.localeCompare(b.path) ||
        (a.line ?? 0) - (b.line ?? 0),
    )
    .slice(0, 1000);
  if (all.length > findings.length && findings.length === 1000) c.truncated.push('only the first 1000 findings');
  const count = (severity: Severity) => findings.filter((f) => f.severity === severity).length;
  return {
    areas,
    findings,
    metrics: {
      findings: { error: count('error'), warning: count('warning'), info: count('info') },
      files_scanned: c.files.length,
      images,
      bundle,
    },
    truncated: c.truncated,
  };
}
