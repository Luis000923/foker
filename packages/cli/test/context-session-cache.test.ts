import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../dist/bin.js');
// biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
type Payload = Record<string, any>;

let root: string;
let config: string;

function run(...argv: string[]): { stdout: string; json: Payload } {
  const stdout = execFileSync(process.execPath, [BIN, ...argv, '--cwd', root], {
    env: { ...process.env, XDG_CONFIG_HOME: config },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { stdout, json: argv.includes('--json') ? JSON.parse(stdout) : {} };
}

const ctx = (...extra: string[]) =>
  run('context', 'fix a', '--anchor', 'src/a.ts', '--json', ...extra).json['data'] as Payload;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-ctxsess-'));
  config = mkdtempSync(join(tmpdir(), 'foker-ctxsess-cfg-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('mkdir', ['-p', join(root, 'src')]);
  writeFileSync(join(root, 'src/a.ts'), 'export function a() { return 1; }\n');
  writeFileSync(join(root, 'src/b.ts'), 'import { a } from "./a"; export const b = a();\n');
  run('map');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe('foker context --session', () => {
  it('without --session output is unchanged and writes nothing', () => {
    const a = run('context', 'fix a', '--anchor', 'src/a.ts').stdout;
    const b = run('context', 'fix a', '--anchor', 'src/a.ts').stdout;
    expect(a).toBe(b);
    expect(a).not.toContain('unchanged since');
    expect(a).not.toContain('[session');
    expect(ctx()['session_cache']).toBeUndefined();
    expect(existsSync(join(root, '.foker/budget/context'))).toBe(false);
  });

  it('reuses unchanged files on the second call', () => {
    const first = ctx('--session', 'sess1');
    expect(first['session_cache'].reused).toEqual([]);
    expect(first['rendered']).toContain('export function a()');
    const second = ctx('--session', 'sess1');
    expect(second['session_cache'].reused.map((r: { path: string }) => r.path).sort()).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
    expect(second['session_cache'].tokens_saved).toBeGreaterThan(0);
    expect(second['rendered']).not.toContain('export function a()');
    expect(second['rendered']).toContain('unchanged since');
    const md = run('context', 'fix a', '--anchor', 'src/a.ts', '--session', 'sess1').stdout;
    expect(md).toContain('tokens saved');
  });

  it('resends a file after it changes and keeps sessions apart', () => {
    ctx('--session', 'sess2');
    writeFileSync(join(root, 'src/a.ts'), 'export function a() { return 2; }\n');
    run('map');
    const after = ctx('--session', 'sess2');
    expect(after['session_cache'].invalidated.map((i: { path: string }) => i.path)).toContain('src/a.ts');
    expect(after['rendered']).toContain('return 2');
    expect(ctx('--session', 'other')['session_cache'].reused).toEqual([]);
  });

  it('never replaces essential task-scope files and records metadata only', () => {
    const data = ctx('--session', 'sess3');
    ctx('--session', 'sess3');
    const cache = readFileSync(join(root, '.foker/budget/context/sess3.json'), 'utf8');
    expect(cache).not.toContain('return 1');
    const activity = readFileSync(join(root, '.foker/budget/activity.jsonl'), 'utf8');
    expect(activity.trim().split('\n')).toHaveLength(2);
    expect(activity).not.toContain('fix a');
    expect(data['files'].length).toBeGreaterThan(0);
  });

  it('persists a context_retrieved event with tokens saved and no free text', () => {
    ctx('--session', 'sess4');
    const second = ctx('--session', 'sess4');
    const events = readFileSync(join(root, '.foker/budget/activity.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Payload);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e['kind'] === 'context_retrieved' && e['source'] === 'foker_managed')).toBe(true);
    expect(events[0]?.['tokens_saved']).toBe(0);
    expect(events[1]?.['tokens_saved']).toBe(second['session_cache'].tokens_saved);
    expect(events[1]?.['tokens_saved']).toBeGreaterThan(0);
    expect(events[1]?.['refs']).toBe(second['session_cache'].reused.length);
    expect(JSON.stringify(events)).not.toContain('fix a');
    expect(run('budget', 'report', '--json').json['data'].savings.measured.tokens_saved).toBe(
      second['session_cache'].tokens_saved,
    );
  });

  it('rejects an unsafe session id', () => {
    expect(() => run('context', 'fix a', '--session', '../x', '--json')).toThrow();
  });

  it('shares unchanged deliveries between sessions of one run only with --run', () => {
    const first = ctx('--session', 'agent-a', '--run', 'r1');
    expect(first['session_cache'].shared).toBe(0);
    // Another agent (new session, e.g. another provider) of the same run gets references.
    const second = ctx('--session', 'agent-b', '--run', 'r1');
    expect(second['session_cache'].shared).toBeGreaterThan(0);
    expect(second['session_cache'].reused.every((r: Payload) => r['source'] === 'run' && r['by'] === 'agent-a')).toBe(
      true,
    );
    expect(second['rendered']).toContain('unchanged in run r1');
    expect(second['rendered']).not.toContain('export function a()');
    // Without --run the same new session receives everything.
    const alone = ctx('--session', 'agent-c');
    expect(alone['session_cache'].reused).toEqual([]);
    expect(alone['rendered']).toContain('export function a()');
    // A different run does not see run r1.
    expect(ctx('--session', 'agent-d', '--run', 'r2')['session_cache'].reused).toEqual([]);
  });

  it('a changed file is resent in full inside a run; only that path is invalidated', () => {
    ctx('--session', 'agent-a', '--run', 'r1');
    writeFileSync(join(root, 'src/a.ts'), 'export function a() { return 3; }\n');
    run('map');
    const after = ctx('--session', 'agent-b', '--run', 'r1');
    expect(after['session_cache'].invalidated.map((i: { path: string }) => i.path)).toEqual(['src/a.ts']);
    expect(after['rendered']).toContain('return 3');
    expect(after['session_cache'].reused.map((r: { path: string }) => r.path)).toEqual(['src/b.ts']);
  });

  it('never reuses across projects and rejects --run without --session or with an unsafe id', () => {
    ctx('--session', 'agent-a', '--run', 'r1');
    const other = mkdtempSync(join(tmpdir(), 'foker-ctxsess-other-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: other });
      execFileSync('mkdir', ['-p', join(other, 'src')]);
      writeFileSync(join(other, 'src/a.ts'), 'export function a() { return 1; }\n');
      execFileSync(process.execPath, [BIN, 'map', '--cwd', other], {
        env: { ...process.env, XDG_CONFIG_HOME: config },
      });
      const out = execFileSync(
        process.execPath,
        [
          BIN,
          'context',
          'fix a',
          '--anchor',
          'src/a.ts',
          '--json',
          '--session',
          'agent-b',
          '--run',
          'r1',
          '--cwd',
          other,
        ],
        { env: { ...process.env, XDG_CONFIG_HOME: config }, encoding: 'utf8' },
      );
      expect(JSON.parse(out).data.session_cache.reused).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
    expect(() => run('context', 'fix a', '--run', 'r1', '--json')).toThrow();
    expect(() => run('context', 'fix a', '--session', 's', '--run', '../x', '--json')).toThrow();
  });

  it('counts only the net saving of references that were really written', () => {
    ctx('--session', 'sess5');
    const second = ctx('--session', 'sess5');
    const cache = second['session_cache'];
    const removed = cache.reused.reduce((n: number, r: { tokens: number }) => n + r.tokens, 0);
    expect(cache.tokens_saved).toBeGreaterThan(0);
    expect(cache.tokens_saved).toBeLessThan(removed);
  });
});
