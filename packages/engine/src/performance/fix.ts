/**
 * `foker optimize --fix`: only edits that cannot change behaviour, on a clean work tree, written atomically
 * and recorded. Everything else stays a finding and becomes a task.
 */
import { posix } from 'node:path';
import { FokerError } from '@foker/core';
import { gitRead } from '../git.js';
import { writeFileAtomic } from '../requirements/index.js';
import { type Collection, collect } from './files.js';
import { fontFaceWithoutDisplay, resolveImage } from './frontend.js';
import { stripMarkupComments, tags } from './scan.js';
import type { Finding } from './types.js';

export const FIXES_PATH = '.foker/performance/fixes.json';

export interface Fix {
  id: string;
  path: string;
  change: string;
}

const DOCKERIGNORE = '.git\nnode_modules\n.env\n.env.*\n.foker\nnpm-debug.log\n';

export interface FixOptions {
  secretGlobs: readonly string[];
  exclude?: readonly string[];
  lang?: string;
  dryRun?: boolean;
}

async function assertCleanTree(root: string): Promise<void> {
  const status = await gitRead(root, ['status', '--porcelain', '--untracked-files=all', '--', '.', ':!.foker']);
  if (status === null) throw new FokerError('FKR-INP-001', '--fix needs a Git repository to stay reviewable');
  if (status.trim()) throw new FokerError('FKR-INP-001', '--fix needs a clean work tree (commit or stash first)');
}

async function rewrite(c: Collection, path: string, findings: Finding[], lang: string | undefined) {
  const source = await c.read(path);
  if (source === null) return null;
  const inserts: { at: number; text: string; fix: Fix }[] = [];
  const ids = new Set(findings.map((f) => f.id));
  if (ids.has('PERF-FE-007'))
    for (const open of fontFaceWithoutDisplay(source))
      inserts.push({
        at: open + 1,
        text: `${source[open + 1] === '\n' ? '\n  ' : ' '}font-display: swap;`,
        fix: { id: 'PERF-FE-007', path, change: 'font-display: swap' },
      });
  if (/\.html?$/i.test(path)) {
    const clean = stripMarkupComments(source);
    const fixable = new Set(findings.filter((f) => f.id === 'PERF-FE-003').map((f) => f.line));
    for (const tag of tags(clean)) {
      if (tag.name === 'html' && ids.has('PERF-SEO-003') && lang && !tag.attrs.has('lang'))
        inserts.push({
          at: tag.index + 5,
          text: ` lang="${lang}"`,
          fix: { id: 'PERF-SEO-003', path, change: `lang="${lang}"` },
        });
      if (tag.name !== 'img' || !fixable.has(clean.slice(0, tag.index).split('\n').length)) continue;
      if (['width', 'height', 'style', 'class', 'sizes', 'srcset'].some((a) => tag.attrs.has(a))) continue;
      const src = tag.attrs.get('src');
      const image = src ? await resolveImage(c, path, src) : null;
      if (!image?.size) continue;
      const change = `width="${image.size.width}" height="${image.size.height}"`;
      inserts.push({ at: tag.index + 4, text: ` ${change}`, fix: { id: 'PERF-FE-003', path, change } });
    }
  }
  if (!inserts.length) return null;
  inserts.sort((a, b) => b.at - a.at);
  let content = source;
  for (const insert of inserts) content = content.slice(0, insert.at) + insert.text + content.slice(insert.at);
  return { content, fixes: inserts.reverse().map((i) => i.fix) };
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
  const writes: { path: string; content: string; fixes: Fix[] }[] = [];
  for (const f of findings.filter((f) => f.id === 'PERF-INF-003')) {
    const dir = posix.dirname(f.path);
    const path = dir === '.' ? '.dockerignore' : `${dir}/.dockerignore`;
    if (c.files.some((x) => x.path === path) || writes.some((w) => w.path === path)) continue;
    writes.push({ path, content: DOCKERIGNORE, fixes: [{ id: f.id, path, change: 'created' }] });
  }
  const targets = findings.filter((f) => f.auto_fixable || (f.id === 'PERF-SEO-003' && options.lang));
  for (const path of [...new Set(targets.filter((f) => f.id !== 'PERF-INF-003').map((f) => f.path))].sort()) {
    const result = await rewrite(
      c,
      path,
      targets.filter((f) => f.path === path),
      options.lang,
    );
    if (result) writes.push({ path, ...result });
  }
  const applied = writes.flatMap((w) => w.fixes);
  if (!options.dryRun && writes.length) {
    for (const write of writes) await writeFileAtomic(c.root, write.path, write.content);
    await writeFileAtomic(c.root, FIXES_PATH, `${JSON.stringify({ applied }, null, 2)}\n`);
  }
  return { applied, dry_run: Boolean(options.dryRun) };
}
