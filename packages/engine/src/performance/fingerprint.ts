/** Identity of everything a performance evaluation reads: unchanged means measures need not run again. */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { trustOptions, trustState } from '../authz/trust.js';
import { loadConfig } from '../config.js';
import { canonicalDigest } from '../integrity/canonical.js';
import { buildOutput, collect } from './files.js';
import type { PerformanceConfig } from './types.js';

export async function performanceFingerprint(
  root: string,
  options: { trustBaseDir?: string | undefined; configPath?: string | undefined } = {},
): Promise<string> {
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const performance = (loaded.config.performance ?? {}) as PerformanceConfig;
  const scan = {
    exclude: [
      // Run state written by Autofoker itself.
      'foker/project/**',
      ...(loaded.mapConfig.exclude ?? []),
      ...(performance.exclude ?? []),
      // Reports are written by the measures themselves.
      ...Object.values(performance.measures ?? {}).flatMap((m) => (m.report ? [m.report] : [])),
    ],
    secretGlobs: loaded.policy.secret_globs,
  };
  const c = await collect(root, scan);
  const paths = [...c.files.map((f) => f.path), ...(await buildOutput(c.root, scan)).files];
  const stamps: string[] = [];
  for (const path of paths) {
    const info = await lstat(join(c.root, path), { bigint: true }).catch(() => null);
    stamps.push(`${path}:${info?.size ?? ''}:${info?.mtimeNs ?? ''}`);
  }
  const trust = await trustState(root, loaded.commandsHash, trustOptions(options)).catch(() => null);
  return canonicalDigest({
    stamps,
    performance: loaded.config.performance ?? null,
    commands: loaded.commandsHash,
    trust: trust?.trusted ? 'trusted' : (trust?.reason ?? 'unknown'),
  });
}
