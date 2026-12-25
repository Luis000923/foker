// Reads the formal checks of the repository: formal/budget/checks.json (one configuration per check) and
// formal/core/<Model>.checks.json (configurations, mutants and witnesses of one model). Used by
// scripts/verify-formal.mjs and by its test.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @typedef {{ id: string, model: string, kind: 'config' | 'mutant' | 'witness', dir: string, path: string, spec: string,
 *   expect: 'pass' | 'violation', property?: string, temporal?: boolean, heavy: boolean, coverage: boolean,
 *   profiles: string[], about: string,
 *   mutant_only_actions?: string[] }} Check
 */

/** Names under INVARIANTS and PROPERTIES of a TLC configuration. @param {string} text */
export function propertiesOf(text) {
  const out = { invariants: /** @type {string[]} */ ([]), properties: /** @type {string[]} */ ([]) };
  let list = /** @type {string[] | null} */ (null);
  for (const line of text.split('\n')) {
    const head = /^(INVARIANTS?|PROPERTY|PROPERTIES)\b(.*)$/.exec(line);
    if (head) list = head[1]?.startsWith('INV') ? out.invariants : out.properties;
    else if (/^[A-Z]/.test(line)) list = null;
    if (list) list.push(...(head ? (head[2] ?? '') : line).split(/\s+/).filter(Boolean));
  }
  return out;
}

/** The configuration without the checked properties. @param {string} text */
function withoutProperties(text) {
  let skip = false;
  return text
    .split('\n')
    .filter((line) => {
      if (/^[A-Z]/.test(line)) skip = /^(INVARIANTS?|PROPERTY|PROPERTIES)\b/.test(line);
      return !skip;
    })
    .join('\n');
}

/**
 * Configuration of a mutant or a witness: the base one with other constants and a single property, so the result
 * says which property detects the defect.
 * @param {string} base @param {Record<string, string>} set @param {string} name @param {boolean} invariant
 */
export function derive(base, set, name, invariant) {
  let text = withoutProperties(base);
  for (const [key, value] of Object.entries(set)) {
    const re = new RegExp(`\\b${key} = ("[^"]*"|\\{[^}]*\\}|\\S+)`);
    if (!re.test(text)) throw new Error(`the configuration has no constant ${key}`);
    text = text.replace(re, () => `${key} = ${value}`);
  }
  // A mutant that stops everybody must break its temporal property, not end before it is checked.
  const deadlock = invariant || /^CHECK_DEADLOCK/m.test(text) ? '' : 'CHECK_DEADLOCK FALSE\n';
  return `${text.trimEnd()}\n${invariant ? 'INVARIANT' : 'PROPERTY'} ${name}\n${deadlock}`;
}

/** Manifests of formal/core. @param {string} root */
export function coreSuites(root) {
  const dir = join(root, 'formal', 'core');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.checks.json'))
    .sort()
    .map((f) => ({ model: f.replace('.checks.json', ''), ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }));
}

/**
 * The traceability table of docs/formal/traceability.md, made from the manifests: requirement, property, the known
 * defects (mutants) that it detects, source code and automated tests. @param {string} root
 */
export function traceMatrix(root) {
  const cell = (/** @type {string} */ text) => text.replace(/[\\|]/g, '\\$&');
  const refs = (/** @type {string[]} */ list) =>
    list.map((ref) => cell(ref.replace(/^packages\//, '').replace('#', ': '))).join('<br>') || '-';
  const out = [];
  for (const m of coreSuites(root)) {
    out.push(
      `## ${m.model}`,
      '',
      '| Property | Requirement | Mutants detected | Code | Tests |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const t of m.trace) {
      const mutants = m.mutants
        .filter((/** @type {any} */ x) => x.violates === t.property)
        .map((/** @type {any} */ x) => `\`${x.name}\``);
      const found = mutants.join(', ') || cell(t.no_mutant ?? '-');
      out.push(`| \`${t.property}\` | ${cell(t.requirement)} | ${found} | ${refs(t.code)} | ${refs(t.tests)} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** Every check. Derived configurations are written to `out`. @param {string} root @param {string} out @returns {Check[]} */
export function loadSuites(root, out) {
  const budget = join(root, 'formal', 'budget');
  const suite = JSON.parse(readFileSync(join(budget, 'checks.json'), 'utf8'));
  /** @type {Check[]} */
  const checks = suite.checks.map((/** @type {any} */ c) => {
    const spec = c.spec ?? suite.spec;
    // TLC does not name a temporal property that fails: the result is only clear when the configuration has one.
    const temporal = c.expect !== 'pass' && propertiesOf(readFileSync(join(budget, c.cfg), 'utf8')).properties;
    return {
      heavy: false,
      coverage: false,
      temporal: temporal && temporal.length === 1 && temporal[0] === c.property,
      ...c,
      id: c.cfg,
      model: spec.replace('.tla', ''),
      kind: c.expect === 'pass' ? 'config' : 'mutant',
      dir: budget,
      path: c.cfg,
      spec,
      mutant_only_actions: suite.mutant_only_actions?.[spec] ?? [],
    };
  });
  const dir = join(root, 'formal', 'core');
  for (const m of coreSuites(root)) {
    const read = (/** @type {string} */ cfg) => readFileSync(join(dir, cfg), 'utf8');
    const common = { model: m.model, dir, spec: m.module, mutant_only_actions: m.mutant_only_actions };
    for (const c of m.configs)
      checks.push({
        ...common,
        id: c.cfg,
        kind: 'config',
        path: c.cfg,
        expect: 'pass',
        heavy: c.heavy === true,
        coverage: c.coverage === true,
        profiles: c.profiles,
        about: '',
      });
    const gates = ['fast', 'standard', 'deep', 'release'];
    for (const x of m.mutants) {
      const base = read(x.base);
      const invariant = propertiesOf(base).invariants.includes(x.violates);
      const path = join(out, `${m.model}-${x.name}.cfg`);
      writeFileSync(path, derive(base, x.set, x.violates, invariant));
      checks.push({
        ...common,
        id: `${m.model}:${x.name}`,
        kind: 'mutant',
        path,
        expect: 'violation',
        property: x.violates,
        temporal: !invariant,
        heavy: false,
        coverage: false,
        profiles: gates,
        about: x.defect,
      });
    }
    for (const w of m.witnesses) {
      const path = join(out, `${m.model}-${w.name}.cfg`);
      writeFileSync(path, derive(read(w.base), {}, w.name, true));
      checks.push({
        ...common,
        id: `${m.model}:${w.name}`,
        kind: 'witness',
        path,
        expect: 'violation',
        property: w.name,
        heavy: false,
        coverage: false,
        profiles: gates,
        about: w.shows,
      });
    }
  }
  return checks;
}

/**
 * How many times each action was taken, from the last coverage table of TLC.
 * @param {string} out @returns {Map<string, number>}
 */
export function takenActions(out) {
  /** @type {Map<string, number>} */
  const taken = new Map();
  for (const table of out.split('The coverage statistics at').slice(-1))
    for (const m of table.matchAll(/^<(\w+) line [^>]*>: \d+:(\d+)/gm))
      taken.set(m[1] ?? '', (taken.get(m[1] ?? '') ?? 0) + Number(m[2]));
  return taken;
}

/**
 * Actions that some configuration reports and none takes. A configuration with another Spec says nothing about the
 * actions that it does not have, so its silence never counts as use.
 * @param {Map<string, number>[]} reports @returns {string[]}
 */
export function deadActions(reports) {
  const names = new Set(reports.flatMap((r) => [...r.keys()]));
  return [...names].filter((name) => name !== 'Init' && reports.every((r) => !r.get(name))).sort();
}
