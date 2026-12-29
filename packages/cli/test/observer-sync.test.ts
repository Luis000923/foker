/** What `foker sync` writes with the experimental observer (ADR-081), and that turning it off leaves nothing behind. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const BIN = resolve(import.meta.dirname, '../dist/bin.js');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
function project(targets = '[claude-code]') {
  const root = mkdtempSync(join(tmpdir(), 'observer-sync-'));
  dirs.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const sync = (experimental = '') => {
    writeFileSync(
      join(root, 'foker.config.yaml'),
      `version: 1\nintegrations: { targets: ${targets} }\n${experimental}`,
    );
    execFileSync(process.execPath, [BIN, 'sync'], { cwd: root, stdio: 'pipe' });
    const files = (readdirSync(root, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .filter((f) => !/[\\/]\.(git|foker)[\\/]/.test(f) && !f.endsWith('foker.config.yaml'));
    return Object.fromEntries(
      files.sort().map((f) => [f.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(f, 'utf8')]),
    );
  };
  return { root, sync };
}
const ON = 'experimental: { observer: true }\n';
const hooks = (files: Record<string, string>) =>
  Object.entries(
    JSON.parse(files['.claude/settings.json'] ?? '{}').hooks as Record<
      string,
      { hooks: { command: string; args?: string[] }[] }[]
    >,
  ).flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => `${event} ${[h.command, ...(h.args ?? [])].join(' ')}`)),
  );

it('is off by default, and off is the same as absent', () => {
  const { sync } = project();
  const absent = sync();
  expect(hooks(absent).filter((h) => h.includes('observe'))).toEqual([]);
  expect(sync('experimental: { observer: false }\n')).toEqual(absent);
});

it('on: six hooks without npx, every policy hook kept, no task tools and nothing to administer', () => {
  const { sync } = project();
  const before = sync();
  const after = sync(ON);
  const added = hooks(after).filter((h) => !hooks(before).includes(h));
  expect(hooks(before).filter((h) => !hooks(after).includes(h))).toEqual([]);
  expect(added.map((h) => h.replace(/ node .*claude-code\.js/, ''))).toEqual([
    'PreToolUse before',
    'Stop stop',
    'SessionStart session',
    'UserPromptSubmit prompt',
    'PostToolUse after',
    'PostToolUseFailure after',
  ]);
  expect(JSON.parse(after['.claude/settings.json'] ?? '').permissions).toEqual(
    JSON.parse(before['.claude/settings.json'] ?? '').permissions,
  );
  expect(before['.mcp.json']).toContain('foker');
  expect(after['.mcp.json'] ?? '').not.toContain('foker');
  expect(before['AGENTS.md']).toContain('foker_task_begin');
  expect(after['AGENTS.md']).not.toContain('foker_task_begin');
  // It is not longer than what it replaces.
  const size = (f: Record<string, string>) => `${f['AGENTS.md']}${f['CLAUDE.md']}`.length;
  expect(size(after)).toBeLessThan(size(before));
});

it('off again: every file is as it was before', () => {
  const { sync } = project();
  const before = sync();
  sync(ON);
  sync(ON);
  const without = (files: Record<string, string>) => {
    const { 'foker/sync-manifest.json': _manifest, ...rest } = files;
    return rest;
  };
  expect(without(sync())).toEqual(without(before));
});

it('the other hosts keep their instructions and their tools', () => {
  const { root, sync } = project('[claude-code, codex, opencode]');
  const before = sync();
  const after = sync(ON);
  expect(after['AGENTS.md']).toBe(before['AGENTS.md']);
  expect(after['.codex/config.toml']).toBe(before['.codex/config.toml']);
  expect(after['opencode.json']).toBe(before['opencode.json']);
  expect(after['CLAUDE.md']).toContain('there is no task to open');
  expect(existsSync(join(root, '.foker/observe'))).toBe(false);
});
