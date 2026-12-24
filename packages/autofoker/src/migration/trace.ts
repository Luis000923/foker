import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError } from '@foker/engine';
import { parse } from 'yaml';
import { readInside } from '../store.js';
import { parseScenarios, type Verdict } from './equivalence.js';
import { findMigration, hashTree, scenariosPath } from './run.js';

/**
 * From each part of the original to where it went. The agent that moves a component writes its files in `trace.yaml`;
 * everything else is worked out here: whether they exist, what proves them, what nobody claims and what is left.
 */

export const tracePath = (id: string) => `foker/migrations/${id}/trace.yaml`;

export type TraceState = 'done' | 'unchanged' | 'dropped' | 'no_target' | 'target_missing';
export interface TraceRow {
  component: string;
  kind: string;
  name: string;
  origin: string[];
  target: string[];
  missing: string[];
  scenarios: string[];
  verdict: Verdict;
  rules: string[];
  state: TraceState;
}
export interface Trace {
  id: string;
  rows: TraceRow[];
  rules: { id: string; component: string; text: string; source: string; scenarios: string[] }[];
  /** Files that are new or changed in the workspace and that no component claims. */
  unclaimed: string[];
  /** Files of the original that no component holds. */
  unassigned: string[];
  complete: boolean;
}

export function traceTemplate(id: string, components: readonly { id: string; kind: string; name: string }[]): string {
  return [
    `# Where each component of the original went (${id}). Write the files of this folder that replace it.`,
    '# `foker migrate --trace` checks that they exist and lists what has no destination.',
    'schema_version: 1',
    'components:',
    ...components.map((c) => `  ${c.id}: []   # ${c.kind} ${c.name.replace(/[\r\n]/g, ' ').slice(0, 100)}`),
    '# Files that belong to no component: the ones that the new framework brings.',
    'support: []',
    '',
  ].join('\n');
}

const bad = (message: string) => new FokerError('FKR-INP-001', message);
const list = (value: unknown, where: string): string[] => {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))
    throw bad(`trace.yaml, ${where}: lista de rutas`);
  for (const v of value as string[])
    if (!v || v.startsWith('/') || v.includes('\\') || v.split('/').includes('..') || /^[a-z]:/i.test(v))
      throw bad(`trace.yaml, ${where}: ruta relativa dentro de la carpeta de trabajo: ${v.slice(0, 80)}`);
  return value as string[];
};

export async function traceMigration(cwd: string, id?: string): Promise<Trace> {
  const { migration: m, home, lost } = await findMigration(cwd, id);
  const place = m.workspace?.path;
  if (!place || lost || m.stage !== 'started') throw bad('La migración no se ha iniciado: usa --start');
  let raw: unknown = {};
  const text = await readInside(home, tracePath(m.id), 1024 * 1024);
  if (text !== undefined)
    try {
      raw = parse(text, { maxAliasCount: 0, customTags: [] });
    } catch (error) {
      throw bad(`trace.yaml: ${(error as Error).message.split('\n')[0]}`);
    }
  const data = (raw ?? {}) as { components?: Record<string, unknown>; support?: unknown };
  const claims = data.components ?? {};
  const known = new Set(m.inventory.components.map((c) => c.id));
  const wrong = Object.keys(claims).filter((c) => !known.has(c));
  if (wrong.length) throw bad(`trace.yaml nombra componentes desconocidos: ${wrong.slice(0, 5).join(', ')}`);
  const scenarios = parseScenarios((await readInside(home, scenariosPath(m.id), 4 * 1024 * 1024)) ?? '').scenarios;
  const { files } = await hashTree(place);
  const names = Object.keys(files);
  // A folder may stand for its files, as `resources/views/`.
  const matches = (target: string) =>
    target.endsWith('/') ? names.filter((n) => n.startsWith(target)) : files[target] ? [target] : [];
  const claimed = new Set(list(data.support, 'support').flatMap(matches));
  const verdicts = new Map(m.verification?.components.map((c) => [c.component, c.verdict]));
  const rows = m.plan.mapping.map((row): TraceRow => {
    const c = m.inventory.components.find((x) => x.id === row.component);
    const target = list(claims[row.component], row.component);
    const missing = target.filter((t) => !matches(t).length);
    for (const t of target) for (const n of matches(t)) claimed.add(n);
    const state: TraceState =
      row.strategy === 'obsolete' || row.strategy === 'no_equivalent'
        ? 'dropped'
        : row.target === 'unchanged' && !target.length
          ? 'unchanged'
          : !target.length
            ? 'no_target'
            : missing.length
              ? 'target_missing'
              : 'done';
    return {
      component: row.component,
      kind: c?.kind ?? 'unknown',
      name: c?.name ?? '',
      origin: c?.sources ?? [],
      target,
      missing,
      scenarios: scenarios.filter((s) => s.covers.includes(row.component)).map((s) => s.id),
      verdict: verdicts.get(row.component) ?? 'NOT_TESTED',
      rules: (m.inventory.rules ?? []).filter((r) => r.component === row.component).map((r) => r.id),
      state,
    };
  });
  const rules = (m.inventory.rules ?? []).map((r) => ({
    id: r.id,
    component: r.component,
    text: r.text,
    source: r.source,
    scenarios: scenarios.filter((s) => s.covers.includes(r.id)).map((s) => s.id),
  }));
  const unclaimed = names.filter((n) => files[n] !== m.source.files[n] && !claimed.has(n)).sort();
  return {
    id: m.id,
    rows,
    rules,
    unclaimed,
    unassigned: m.inventory.unassigned,
    complete:
      rows.every((r) => ['done', 'unchanged', 'dropped'].includes(r.state)) &&
      !unclaimed.length &&
      !m.inventory.unassigned.length,
  };
}

/** Hash of the files of the original now against those of the plan, read one by one: the proof that it did not move. */
export async function originalIntact(cwd: string, id?: string): Promise<{ intact: boolean; changed: string[] }> {
  const { migration: m } = await findMigration(cwd, id);
  const changed: string[] = [];
  for (const [path, hash] of Object.entries(m.source.files)) {
    const full = join(m.source.root, path);
    const same =
      existsSync(full) &&
      createHash('sha256')
        .update(await readFile(full))
        .digest('hex') === hash;
    if (!same) changed.push(path);
  }
  return { intact: changed.length === 0, changed };
}
