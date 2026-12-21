/**
 * Reproducible local measurement of delivered context tokens with the real context engine and CLI.
 * Numbers are Foker token ESTIMATES of the delivered pack (bytes-lf estimator), not provider-reported usage.
 * Output: set FOKER_CONTEXT_SAVINGS_OUT=<file> to write the numbers as JSON; nothing is written otherwise.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../dist/bin.js');
// biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
type Payload = Record<string, any>;

let root: string;
let config: string;

function pack(...extra: string[]): Payload {
  const out = execFileSync(
    process.execPath,
    [
      BIN,
      'context',
      'refactor the report modules',
      '--anchor',
      'src/mod0.ts',
      '--anchor',
      'src/mod1.ts',
      '--anchor',
      'src/mod2.ts',
      '--budget',
      '8000',
      '--json',
      ...extra,
      '--cwd',
      root,
    ],
    { env: { ...process.env, XDG_CONFIG_HOME: config }, encoding: 'utf8', timeout: 60_000 },
  );
  return JSON.parse(out).data as Payload;
}
const sh = (...argv: string[]) =>
  execFileSync(process.execPath, [BIN, ...argv, '--cwd', root], { env: { ...process.env, XDG_CONFIG_HOME: config } });

/** Tokens the host really receives: the pack budget used minus what references removed (net). */
const delivered = (d: Payload): number => d['budget'].used - (d['session_cache']?.tokens_saved ?? 0);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-measure-'));
  config = mkdtempSync(join(tmpdir(), 'foker-measure-cfg-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'src'));
  for (let i = 0; i < 10; i++) {
    const body = Array.from(
      { length: 12 },
      (_, n) => `export function report${i}_${n}(value: number): number { return value * ${n + 1} + ${i}; }`,
    );
    const imports = i > 0 ? `import { report${i - 1}_0 } from './mod${i - 1}';\n` : '';
    writeFileSync(
      join(root, `src/mod${i}.ts`),
      `${imports}${body.join('\n')}\nexport const used${i} = ${i > 0 ? `report${i - 1}_0(1)` : 0};\n`,
    );
  }
  sh('map');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe('delivered-token measurement (local estimates)', () => {
  it('repeated pack, selective invalidation and cross-agent reuse deliver fewer tokens', () => {
    const baseline = pack();
    const base = baseline['budget'].used as number;
    const results: Payload = { estimator: baseline['budget'].estimator, pack_tokens: base };

    // 1. Same agent asks again: unchanged files become references.
    pack('--session', 'm1');
    const again = pack('--session', 'm1');
    // Every counted reference really is a line in the delivered text, and nothing else was dropped.
    expect(((again['rendered'] as string).match(/\[unchanged since /g) ?? []).length).toBe(
      again['session_cache'].reused.length,
    );
    // What the previous accounting claimed: every unchanged file counted, replaced or not.
    const legacyClaim = (again['files'] as Payload[]).reduce((n, f) => n + f['tokens'], 0);
    results['repeat_same_session'] = {
      legacy_claimed_saved: legacyClaim,
      real_saved: again['session_cache'].tokens_saved,
      before: base,
      after: delivered(again),
      reused: again['session_cache'].reused.length,
    };

    // 2. One file changes: only that file is resent in full.
    writeFileSync(
      join(root, 'src/mod5.ts'),
      `${'export const changed = 1;\n'.repeat(5)}export function report5_0() { return 1; }\n`,
    );
    sh('map');
    const changed = pack('--session', 'm1');
    const wholeChanged = pack();
    results['one_file_changed'] = {
      before: wholeChanged['budget'].used,
      after: delivered(changed),
      invalidated: changed['session_cache'].invalidated.map((i: Payload) => i['path']),
      still_reused: changed['session_cache'].reused.map((r: Payload) => r['path']),
    };

    // 3. A second agent of the same run (other provider) joins.
    pack('--session', 'agentA', '--run', 'run1');
    const without = pack('--session', 'agentB-norun');
    const withRun = pack('--session', 'agentB', '--run', 'run1');
    results['second_agent_same_run'] = {
      before: delivered(without),
      after: delivered(withRun),
      shared_refs: withRun['session_cache'].shared,
    };

    // The numbers are written only on request (FOKER_CONTEXT_SAVINGS_OUT=<file>), never to a fixed temp path.
    const out = process.env['FOKER_CONTEXT_SAVINGS_OUT'];
    if (out) writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
    expect(results['repeat_same_session'].after).toBeLessThan(results['repeat_same_session'].before);
    expect(results['one_file_changed'].after).toBeLessThan(results['one_file_changed'].before);
    expect(results['one_file_changed'].invalidated).toContain('src/mod5.ts');
    expect(results['one_file_changed'].invalidated).not.toContain('src/mod0.ts');
    expect(results['one_file_changed'].still_reused).toEqual(
      expect.arrayContaining(['src/mod0.ts', 'src/mod1.ts', 'src/mod2.ts']),
    );
    expect(results['second_agent_same_run'].after).toBeLessThan(results['second_agent_same_run'].before);
  }, 120_000);
});
