import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { changesOnlyWords, chooseMode, executionOf } from '../src/index.js';

type AutofokerItem = Parameters<typeof executionOf>[1];

interface Case {
  set: 'design' | 'reserved';
  category: string;
  title: string;
  kind: AutofokerItem['kind'];
  files?: Record<string, number>;
  scope?: string[];
  accept: string[];
}
const { cases } = JSON.parse(readFileSync(new URL('./auto-corpus.json', import.meta.url), 'utf8')) as { cases: Case[] };

it('chooses a proportionate mode for work of many kinds', async () => {
  const misses: string[] = [];
  for (const c of cases) {
    const root = mkdtempSync(join(tmpdir(), 'foker corpus '));
    for (const [path, size] of Object.entries(c.files ?? {})) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'x'.repeat(size));
    }
    const files = Object.keys(c.files ?? {});
    const item = { id: 'U01', title: c.title, kind: c.kind, scope: c.scope ?? files, files, deps: [], escalations: 0 };
    const { mode } = await executionOf(root, item as unknown as AutofokerItem, { model: null } as never, null);
    if (!c.accept.includes(mode)) misses.push(`${c.set} ${c.title}: ${mode}`);
    rmSync(root, { recursive: true, force: true });
  }
  expect(new Set(cases.map((c) => c.category)).size).toBeGreaterThanOrEqual(12);
  // Known limit: a wording that the rules do not know gets more process than it needs, never less.
  expect(misses).toEqual(['reserved Rename the label of the save button: standard']);
});

it('goes up when the change grows more than its plan, and words never hide a risk', () => {
  const base = { source_tokens: 800, layers: 1, risk: [], uncertain: 0 };
  expect(chooseMode({ ...base, observed_tokens: 9_000 }).mode).toBe('direct');
  expect(chooseMode({ ...base, observed_tokens: 60_000 }).mode).toBe('standard');
  expect(chooseMode({ ...base, source_tokens: 20_000, wording: true }).mode).toBe('direct');
  expect(chooseMode({ ...base, source_tokens: 20_000, wording: true, risk: ['auth'] }).mode).toBe('standard');
});

it('does not take a noun that looks like words for a change of words', () => {
  const words = (title: string) => changesOnlyWords({ title, kind: 'fix' });
  for (const title of [
    'Fix the label printer crash',
    'Update the text search index',
    'Change the placeholder substitution in the template engine',
    'Actualiza las etiquetas de envío con el peso calculado',
    'Fix the label in the printer driver to stop crashes',
    'Implementar redacción de datos personales en los logs',
    'Fix the typo in the parser and rewrite its loop',
  ])
    expect(words(title), title).toBe(false);
  for (const title of ['Fix the heading of the contact page', 'Corrige la errata en el pie', 'Update the text'])
    expect(words(title), title).toBe(true);
});
