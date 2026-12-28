import { FokerError } from '@foker/engine';
import { parse } from 'yaml';
import { readInside } from '../store.js';
import { parseScenarios, type Verdict } from './equivalence.js';
import { findMigration, hashTree, ignoredBy, scenariosPath } from './run.js';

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
  /** Code that is new or changed in the workspace and that no component claims. */
  unclaimed: string[];
  /** New files that hold no code of the application (Foker, lock files, tests, documents): counted, not asked. */
  support: number;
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
    '# Code that belongs to no component, as folders when possible: what the new framework brings (`config/`). Tests,',
    '# lock files, documents and the files of Foker need no line.',
    'support: []',
    '',
  ].join('\n');
}

/** What Foker writes for the agents of a project. */
const FOKER_FILE =
  /^(foker\/|\.claude\/|\.codex\/|\.agents\/|\.opencode\/|AGENTS\.md$|CLAUDE\.md$|foker\.config\.yaml$|opencode\.json$|\.mcp\.json$)/;
/** Tests prove the application and are not part of it. */
const TEST_FILE = /^(tests?|specs?|e2e|cypress)\/|(^|\/)__tests__\/|[._-](test|spec)\.[^/.]+$|(^|\/)test_[^/]+\.py$/i;
/** Files that cannot change what the application does. Settings, services and manifests can: those are asked for. */
const INERT_FILE =
  /(^|\/)(\.git(ignore|attributes|keep)|\.editorconfig|\.dockerignore|\.nvmrc|LICENSE[^/]*)$|(^|\/)\.env\.(example|sample|template)$|(^|\/)(pyproject\.toml|requirements[^/]*\.txt|go\.(mod|sum)|Cargo\.toml|composer\.json|Gemfile)$|\.(md|lock)$|(^|\/)(package-lock|npm-shrinkwrap|tsconfig[^/]*|nest-cli)\.json$|(^|\/)pnpm-lock\.yaml$|(^|\/)(phpunit|vitest|jest|pytest)[^/]*\.(xml|dist|ini)$/i;
/** `trace.yaml` still names these when somebody wants to; nobody has to. */
export const isSupportFile = (path: string): boolean =>
  FOKER_FILE.test(path) || TEST_FILE.test(path) || INERT_FILE.test(path);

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
  // What Git ignores is written by tools and does not leave the workspace: it is neither work nor a destination.
  const ignored = await ignoredBy(place);
  const names = Object.keys(files).filter((f) => !ignored(f));
  const visible = new Set(names);
  // A folder may stand for its files, as `resources/views/`.
  const matches = (target: string) =>
    target.endsWith('/') ? names.filter((n) => n.startsWith(target)) : visible.has(target) ? [target] : [];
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
  const loose = names.filter((n) => files[n] !== m.source.files[n] && !claimed.has(n)).sort();
  // A file of the original that changed is never support: somebody has to say what happened to it.
  const support = loose.filter((n) => m.source.files[n] === undefined && isSupportFile(n));
  const unclaimed = loose.filter((n) => !support.includes(n));
  return {
    id: m.id,
    rows,
    rules,
    unclaimed,
    support: support.length,
    unassigned: m.inventory.unassigned,
    complete:
      rows.every((r) => ['done', 'unchanged', 'dropped'].includes(r.state)) &&
      !unclaimed.length &&
      !m.inventory.unassigned.length,
  };
}
