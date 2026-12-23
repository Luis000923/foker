/**
 * `foker optimize --fix`: only edits that cannot change behaviour or layout, and only in HTML files that are
 * tracked by Git and unmodified, are not protected, vendored, generated or minified, and decode as UTF-8 with
 * an exact byte round trip. Everything else stays a finding and becomes a task.
 */
import { chmod, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, matchGlobs } from '@foker/core';
import { gitRead } from '../git.js';
import { writeFileAtomic } from '../requirements/index.js';
import { type Collection, collect, LIMITS, readBytes } from './files.js';
import { intrinsicSizeIsSafe, resolveImage } from './frontend.js';
import { isGenerated, isNoise } from './noise.js';
import { HTML_RAW, scanTags } from './scan.js';
import type { Finding } from './types.js';

export const FIXES_PATH = '.foker/performance/fixes.json';

export interface Fix {
  id: string;
  path: string;
  change: string;
}

export interface FixOptions {
  secretGlobs: readonly string[];
  protectedPaths?: readonly string[];
  exclude?: readonly string[];
  lang?: string;
  dryRun?: boolean;
}

const MINIFIED_LINE = 2000;

async function assertCleanTree(root: string): Promise<void> {
  const status = await gitRead(root, ['status', '--porcelain', '--untracked-files=all', '--', '.', ':!.foker']);
  if (status === null) throw new FokerError('FKR-INP-001', '--fix needs a Git repository to stay reviewable');
  if (status.trim()) throw new FokerError('FKR-INP-001', '--fix needs a clean work tree (commit or stash first)');
}

/** The text of a file `--fix` may edit, or `null`. */
async function editable(root: string, path: string, protectedPaths: readonly string[]): Promise<string | null> {
  if (!/\.html?$/i.test(path) || isNoise(path) || matchGlobs(path, [...protectedPaths])) return null;
  const bytes = await readBytes(root, path, LIMITS.textBytes);
  if (!bytes || bytes.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null;
  if (isGenerated(text) || text.split('\n').some((line) => line.length > MINIFIED_LINE)) return null;
  // Tracked and unmodified: the committed blob is these very bytes (ignored files are in no commit).
  return (await gitRead(root, ['cat-file', 'blob', `HEAD:./${path}`])) === text ? text : null;
}

async function rewrite(c: Collection, path: string, text: string, lang: string | undefined) {
  // Template syntax or markup that cannot be followed: not a static page.
  if (/\{\{|\{%|<%|<\?/.test(text)) return null;
  const { tags, broken } = scanTags(text, { raw: HTML_RAW });
  if (broken) return null;
  const inserts: { at: number; text: string; fix: Fix }[] = [];
  const roots = tags.filter((t) => t.name.toLowerCase() === 'html');
  const root = roots[0];
  if (lang && root && roots.length === 1 && !root.attrs.has('lang') && !root.attrs.has('xml:lang'))
    inserts.push({
      at: root.index + 5,
      text: ` lang="${lang}"`,
      fix: { id: 'PERF-SEO-003', path, change: `lang="${lang}"` },
    });
  if (await intrinsicSizeIsSafe(c, path, text))
    for (const tag of tags) {
      if (tag.name.toLowerCase() !== 'img') continue;
      if (['width', 'height', 'style', 'sizes', 'srcset'].some((a) => tag.attrs.has(a))) continue;
      const src = tag.attrs.get('src');
      const image = src ? await resolveImage(c, path, src) : null;
      if (!image?.size) continue;
      const change = `width="${image.size.width}" height="${image.size.height}"`;
      inserts.push({ at: tag.index + 4, text: ` ${change}`, fix: { id: 'PERF-FE-003', path, change } });
    }
  if (!inserts.length) return null;
  let content = text;
  for (const insert of [...inserts].sort((a, b) => b.at - a.at))
    content = content.slice(0, insert.at) + insert.text + content.slice(insert.at);
  return { content, fixes: inserts.map((i) => i.fix) };
}

export async function applyFixes(
  root: string,
  findings: Finding[],
  options: FixOptions,
): Promise<{ applied: Fix[]; dry_run: boolean }> {
  if (options.lang !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(options.lang))
    throw new FokerError('FKR-CFG-001', 'performance.lang is not a language tag');
  if (!options.dryRun) await assertCleanTree(root);
  const c = await collect(root, { exclude: options.exclude ?? [], secretGlobs: options.secretGlobs });
  const targets = findings.filter((f) => f.auto_fixable || (f.id === 'PERF-SEO-003' && options.lang));
  const writes: { path: string; content: string; fixes: Fix[] }[] = [];
  for (const path of [...new Set(targets.map((f) => f.path))].sort()) {
    const text = await editable(c.root, path, options.protectedPaths ?? []);
    const result = text === null ? null : await rewrite(c, path, text, options.lang);
    if (result) writes.push({ path, ...result });
  }
  const applied = writes.flatMap((w) => w.fixes);
  if (!options.dryRun && writes.length) {
    for (const write of writes) {
      const { mode } = await lstat(join(c.root, write.path));
      await writeFileAtomic(c.root, write.path, write.content);
      await chmod(join(c.root, write.path), mode & 0o777);
    }
    await writeFileAtomic(c.root, FIXES_PATH, `${JSON.stringify({ applied }, null, 2)}\n`);
  }
  return { applied, dry_run: Boolean(options.dryRun) };
}
