import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasUnmanagedReference } from '../src/attribution/render.js';
import { shrinkPayload } from '../src/compressor/shrink.js';
import { planRequirements } from '../src/requirements/index.js';

const BOUND_MS = 2000;

describe('hasUnmanagedReference', () => {
  it.each([
    ['[![x](https://img.shields.io/badge/Built_with-Foker-blue)](u)', true],
    ['see https://github.com/Luis000923/Foker for more', true],
    ['Built with Foker', true],
    ['powered by foker', true],
    ['https://img.shields.io/badge/other-blue', false],
    ['![x](img.shields.io/badge/a) Foker', false],
    ['no reference here', false],
  ])('%j -> %s', (text, expected) => {
    expect(hasUnmanagedReference(text)).toBe(expected);
  });

  it('stays linear on repeated badge prefixes', () => {
    const text = 'img.shields.io/badge/'.repeat(5_000) + 'a'.repeat(50_000);
    const t = performance.now();
    expect(hasUnmanagedReference(text)).toBe(false);
    expect(performance.now() - t).toBeLessThan(BOUND_MS);
  });
});

describe('shrinkPayload whitespace handling', () => {
  it('strips trailing whitespace identically for yaml and csv', () => {
    expect(shrinkPayload('a: 1   \n\n# c\nb: 2\t\n', { format: 'yaml' }).text).toBe('a: 1\nb: 2');
    expect(shrinkPayload('a,b  \n\n1,2\t\n', { format: 'csv' }).text).toBe('a,b\n1,2');
  });

  it('is linear on long whitespace runs followed by text', () => {
    const line = `${' '.repeat(50_000)}x${' '.repeat(50_000)}y`;
    for (const format of ['yaml', 'csv'] as const) {
      const t = performance.now();
      shrinkPayload(line, { format });
      expect(performance.now() - t).toBeLessThan(BOUND_MS);
    }
  });
});

describe('planRequirements name slug', () => {
  it('handles pathological names in linear time', async () => {
    const root = await mkdtemp(join(tmpdir(), 'foker-redos-'));
    try {
      for (const name of [`${'-'.repeat(50_000)}!`, `a${'-'.repeat(50_000)}`, '-'.repeat(50_000)]) {
        const t = performance.now();
        const plan = await planRequirements(
          root,
          { schema_version: 1, idea: 'x app' },
          { name, appDir: 'apps/web', cssPath: 'apps/web/app/tokens.css' },
        );
        expect(plan.files.length).toBeGreaterThan(0);
        expect(performance.now() - t).toBeLessThan(2_000);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
