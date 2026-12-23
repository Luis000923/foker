/**
 * Measured tools (`performance.measures`). A measure is a command of the project: it runs only when the
 * workspace trust covers it (ADR-056, same binding as validation checks). Anything else is never a pass.
 */
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';
import { DEFAULT_POLICY, redactFreeText, runCheck } from '@foker/policy';
import { trustOptions, trustState } from '../authz/trust.js';
import { loadConfig } from '../config.js';
import { readBytes } from './files.js';
import type { MeasureConfig, MeasureResult } from './types.js';

const MAX_OUTPUT = 8 * 1024 * 1024;

type Metrics = Record<string, number>;

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Scores (0–100) and Core Web Vitals of a Lighthouse JSON report. Throws on anything else. */
export function parseLighthouse(text: string): Metrics {
  const report = JSON.parse(text) as {
    categories?: Record<string, { score?: unknown }>;
    audits?: Record<string, { numericValue?: unknown }>;
    runtimeError?: { code?: unknown };
  };
  if (!report || typeof report !== 'object' || !report.categories) throw new Error('not a Lighthouse report');
  if (report.runtimeError?.code) throw new Error(`Lighthouse runtime error: ${String(report.runtimeError.code)}`);
  const out: Metrics = {};
  for (const [category, name] of [
    ['performance', 'performance'],
    ['accessibility', 'accessibility'],
    ['seo', 'seo'],
    ['best-practices', 'best_practices'],
  ] as const) {
    const score = num(report.categories[category]?.score);
    if (score !== undefined && score >= 0 && score <= 1) out[name] = Math.round(score * 100);
  }
  for (const [audit, name] of [
    ['largest-contentful-paint', 'lcp_ms'],
    ['cumulative-layout-shift', 'cls'],
    ['interaction-to-next-paint', 'inp_ms'],
    ['total-blocking-time', 'tbt_ms'],
    ['first-contentful-paint', 'fcp_ms'],
  ] as const) {
    const value = num(report.audits?.[audit]?.numericValue);
    if (value !== undefined) out[name] = name === 'cls' ? Math.round(value * 1000) / 1000 : Math.round(value);
  }
  return out;
}

function parseJson(text: string, paths: Record<string, string>): Metrics {
  const data: unknown = JSON.parse(text);
  const out: Metrics = {};
  for (const [name, path] of Object.entries(paths)) {
    let at: unknown = data;
    for (const key of path.split('.'))
      at = at && typeof at === 'object' && Object.hasOwn(at, key) ? (at as Record<string, unknown>)[key] : undefined;
    const value = num(at);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** Each pattern is applied line by line (bounded), so hostile output cannot make it run over megabytes. */
function parseRegex(text: string, patterns: Record<string, string>): Metrics {
  const lines = text.split('\n').slice(-5000);
  const out: Metrics = {};
  for (const [name, source] of Object.entries(patterns)) {
    const pattern = new RegExp(source);
    for (const line of lines) {
      const raw = pattern.exec(line.slice(0, 1000))?.[1];
      const value = raw === undefined || !raw.trim() ? Number.NaN : Number(raw);
      if (Number.isFinite(value)) out[name] = value;
    }
  }
  return out;
}

export function parseMeasure(config: Pick<MeasureConfig, 'parser' | 'metrics'>, text: string): Metrics {
  if (config.parser === 'lighthouse') return parseLighthouse(text);
  if (config.parser === 'json') return parseJson(text, config.metrics ?? {});
  return parseRegex(text, config.metrics ?? {});
}

export interface MeasureOptions {
  trustBaseDir?: string | undefined;
  configPath?: string | undefined;
  env?: NodeJS.ProcessEnv;
}

/** Identity of the report file: an unchanged one is a previous run's and is never read as this measure. */
const stamp = async (path: string) => {
  const info = await lstat(path, { bigint: true }).catch(() => null);
  return info ? `${info.mtimeNs}:${info.size}:${info.ino}` : '';
};

const LIGHTHOUSE_METRICS = [
  'performance',
  'accessibility',
  'seo',
  'best_practices',
  'lcp_ms',
  'cls',
  'inp_ms',
  'tbt_ms',
  'fcp_ms',
];
const provides = (measure: Pick<MeasureConfig, 'parser' | 'metrics'>) =>
  measure.parser === 'lighthouse' ? LIGHTHOUSE_METRICS : Object.keys(measure.metrics ?? {});

async function runOne(root: string, name: string, options: MeasureOptions): Promise<MeasureResult> {
  const fail = (status: MeasureResult['status'], note: string): MeasureResult => ({
    name,
    status,
    metrics: {},
    note,
  });
  // Reloaded and re-checked for every measure: an earlier command may have changed scripts or configuration.
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const measure = loaded.config.validation.measures?.[name] as (MeasureConfig & { timeout_s: number }) | undefined;
  if (!measure) return fail('invalid', 'not configured');
  const trust = await trustState(root, loaded.commandsHash, trustOptions(options)).catch(() => null);
  if (!trust?.trusted)
    return fail(
      'untrusted',
      `not executed: ${trust?.reason ?? 'trust unavailable'}; a person must run "foker trust" in a terminal`,
    );
  let report: string | undefined;
  if (measure.report !== undefined) {
    report = posix.normalize(measure.report);
    if (isAbsolute(report) || report === '..' || report.startsWith('../') || report.includes('\\'))
      return fail('invalid', 'report must be a path inside the project');
  }
  const before = report ? await stamp(join(root, report)) : '';
  const chunks: Buffer[] = [];
  let size = 0;
  const env = options.env ?? process.env;
  const result = await runCheck(
    { name, run: measure.run, timeout_s: measure.timeout_s, ...(measure.cwd ? { cwd: measure.cwd } : {}) },
    {
      root,
      env,
      envAllowlist: loaded.policy.env_allowlist ?? DEFAULT_POLICY.env_allowlist,
      onChunk: (stream, chunk) => {
        if (stream !== 'stdout') return;
        size += chunk.length;
        if (size <= MAX_OUTPUT) chunks.push(chunk);
      },
    },
  );
  if (result.notExecuted) return fail('unavailable', 'the tool could not be executed (is it installed?)');
  if (result.status !== 'pass') return fail('failed', `command ${result.status} (exit ${result.exit_code})`);
  let text: string;
  if (report) {
    const after = await stamp(join(root, report));
    if (!after || after === before) return fail('invalid', 'the command did not write the report file');
    const real = await realpath(root);
    const inside = !relative(real, await realpath(join(real, report))).startsWith('..');
    const bytes = inside ? await readBytes(real, report, MAX_OUTPUT) : null;
    if (!bytes) return fail('invalid', 'report file unreadable, too large or outside the project');
    text = bytes.toString('utf8');
  } else {
    if (size > MAX_OUTPUT) return fail('invalid', 'output larger than 8 MiB');
    text = Buffer.concat(chunks).toString('utf8');
  }
  try {
    const metrics = parseMeasure(measure, text);
    if (!Object.keys(metrics).length) return fail('invalid', 'no metric found in the output');
    return { name, status: 'measured', metrics };
  } catch (error) {
    return fail('invalid', `output not parsed: ${redactFreeText((error as Error).message).slice(0, 120)}`);
  }
}

export async function runMeasures(root: string, options: MeasureOptions = {}): Promise<MeasureResult[]> {
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const out: MeasureResult[] = [];
  for (const name of Object.keys(loaded.config.validation.measures ?? {}).sort()) {
    try {
      const result = await runOne(root, name, options);
      const config = loaded.config.validation.measures?.[name] as MeasureConfig;
      const delivered = provides(config);
      // A configured JSON or regex metric that is missing makes the measure incomplete.
      const complete =
        result.status !== 'measured' ||
        config.parser === 'lighthouse' ||
        delivered.every((metric) => metric in result.metrics);
      out.push({
        ...result,
        ...(complete ? {} : { status: 'invalid' as const, note: 'a configured metric is missing' }),
        provides: delivered,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      out.push({ name, status: 'invalid', metrics: {}, note: error.message.slice(0, 200) });
    }
  }
  return out;
}
