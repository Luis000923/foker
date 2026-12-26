import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { currentEvidenceInputs, gitRead, loadSealed, pathInScope, resolveAuthz, TaskStore } from '@foker/engine';
import type { AutofokerItem, VerifyRecord } from '@foker/schemas';

/**
 * Read-only assessment of a `foker.verify/1` record: integrity of the historical evidence is kept apart from
 * the currency of its result on the current tree. Independence of later changes must be proven; otherwise the
 * result needs a new validation. Never writes state, approvals, trust or grants.
 */

export type ChangeCategory = 'related' | 'dependency' | 'policy' | 'config' | 'unknown' | 'independent';
export type ChangeSet = Record<ChangeCategory, string[]>;
export type EvidenceIntegrity = 'ok' | 'failed' | 'legacy' | 'missing';
export type EvidenceCurrency = 'current' | 'current_independent' | 'revalidation_required' | 'invalid';

export interface EvidenceAssessment {
  integrity: EvidenceIntegrity;
  currency: EvidenceCurrency;
  reasons: string[];
  changes: ChangeSet;
  policy_changed: boolean | null;
  config_changed: boolean | null;
  commands_changed: boolean | null;
  scope_changed: boolean;
}

/** Verify record as returned by `verifyTask` (adds the submitted evidence the record refers to). */
export type VerifyOutcome = VerifyRecord & { submitted?: { sealed?: { ref: string } | null } | null };

const DEPENDENCY =
  /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|\.yarnrc(\.yml)?|bun\.lockb?|Cargo\.(toml|lock)|go\.(mod|sum|work)|requirements.*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|composer\.(json|lock)|\.nvmrc|\.node-version|\.python-version|\.tool-versions|rust-toolchain(\.toml)?)$/;
const CONFIG_NAME =
  /^(tsconfig.*\.json|(vitest|jest|vite|babel|eslint|biome|prettier|rollup|webpack|tsup)\.config\..*|biome\.jsonc?|\.(eslintrc|prettierrc|babelrc|npmrc|editorconfig).*|Makefile|justfile|Dockerfile.*|docker-compose.*\.ya?ml)$/;
const FOKER_RUNTIME = /^\.foker\/(autofoker|tasks|runs|objects|map|cache)(\/|$)/;
// `.txt` is not inert: fixtures and inputs read by tests use it.
const INERT = /\.(md|markdown|rst|adoc)$/i;
const TEST_SEGMENT = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'fixtures',
  'fixture',
  'testdata',
  '__snapshots__',
  'e2e',
]);
// Exact names only, optionally with a text extension: LICENSE-handler.js is code, not documentation.
const INERT_NAME = /^(LICENSE|NOTICE|AUTHORS|CHANGELOG)(\.(md|markdown|rst|adoc|txt))?$/i;
const POLICY_FILE = 'foker.config.yaml';

/** Backslashes to '/', no leading './', no duplicate slashes: paths and globs compare in one form. */
const normalize = (value: string) =>
  value
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(\.\/)+/, '');

export function classifyChanges(input: {
  changed: string[];
  itemScope: string[];
  taskScope: string[];
  configPath?: string;
}): ChangeSet {
  const out: ChangeSet = { related: [], dependency: [], policy: [], config: [], unknown: [], independent: [] };
  const scopes = [input.itemScope, input.taskScope].map((scope) => scope.map(normalize));
  const configPath = input.configPath ? normalize(input.configPath) : POLICY_FILE;
  for (const path of [...new Set(input.changed.map(normalize))].sort()) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    let category: ChangeCategory;
    if (FOKER_RUNTIME.test(path)) continue;
    if (scopes.some((scope) => pathInScope(path, scope))) category = 'related';
    else if (DEPENDENCY.test(name)) category = 'dependency';
    else if (path === configPath || path === POLICY_FILE) category = 'policy';
    else if (path.startsWith('.foker/') || path.startsWith('.github/workflows/') || CONFIG_NAME.test(name))
      category = 'config';
    else if ((INERT.test(name) || INERT_NAME.test(name)) && !path.split('/').some((seg) => TEST_SEGMENT.has(seg)))
      category = 'independent';
    else category = 'unknown';
    out[category].push(path);
  }
  return out;
}

const MAX_TOTAL = 32 * 1024 * 1024;

/**
 * Reference proof: an inert-looking file is independent only if no other tracked non-doc file mentions its
 * basename or path (a test may read it). Text files are read whole (a partial read proves nothing) within a
 * total budget; budget exceeded, no git or a read error => no proof. Binary files (NUL in the first 8 KiB) are skipped.
 */
async function unreferenced(root: string, candidates: string[]): Promise<Set<string> | null> {
  // Tracked files plus untracked ones not ignored by .gitignore: uncommitted code may read a document too.
  // Without the global and info excludes the second list can only be larger, which is the safe side.
  const [tracked, untracked] = await Promise.all([
    gitRead(root, ['ls-files', '-z', '--', '.']),
    gitRead(root, ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z', '--', '.']),
  ]);
  if (tracked === null || untracked === null) return null;
  const listing = `${tracked}\0${untracked}`;
  // Literal names are not enough: code may read documents through a glob or by listing their directory, so
  // a mention of the parent directory or of an extension pattern also counts as a reference.
  const needles = candidates.map((path) => {
    const slash = path.lastIndexOf('/');
    const name = path.slice(slash + 1);
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : null;
    // Every ancestor directory: a recursive listing of `docs` also reads `docs/guides/a.md`.
    const parts = path.split('/').slice(0, -1);
    const dirs = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    const tokens = [path, name];
    if (ext) tokens.push(`*${ext}`, `\\${ext}`, `'${ext}'`, `"${ext}"`, `\`${ext}\``);
    for (const dir of dirs) tokens.push(`${dir}/`, `'${dir}'`, `"${dir}"`, `\`${dir}\``);
    return { path, bytes: tokens.map((t) => Buffer.from(t)) };
  });
  const referenced = new Set<string>();
  let total = 0;
  for (const file of listing.split('\0').filter(Boolean).map(normalize)) {
    const name = file.slice(file.lastIndexOf('/') + 1);
    // Foker's own run data (titles, scopes) is not code that reads documents.
    if (FOKER_RUNTIME.test(file)) continue;
    const doc = INERT.test(name) || INERT_NAME.test(name);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(join(root, file), 'r');
      const stats = await handle.stat();
      if (!stats.isFile()) continue;
      const head = Buffer.alloc(Math.min(stats.size, 8192));
      const first = await handle.read(head, 0, head.length, 0);
      if (head.subarray(0, first.bytesRead).includes(0)) continue; // binary
      if (doc) {
        // A document with a shebang or an executable bit is a program: search it, and never call it inert.
        const program =
          head.subarray(0, 2).toString() === '#!' || (process.platform !== 'win32' && (stats.mode & 0o111) !== 0);
        if (!program) continue;
        if (needles.some((n) => n.path === file)) referenced.add(file);
      }
      total += stats.size;
      if (total > MAX_TOTAL) return null;
      const buffer = Buffer.alloc(stats.size);
      const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
      if (bytesRead !== stats.size) return null; // changed while reading: no proof
      const data = buffer;
      for (const n of needles) if (n.bytes.some((b) => data.includes(b))) referenced.add(n.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // tracked but deleted
      return null;
    } finally {
      await handle?.close();
    }
  }
  return new Set(needles.map((n) => n.path).filter((p) => !referenced.has(p)));
}

const same = (a: string | null, b: string | null | undefined): boolean | null =>
  a === null || b === null || b === undefined ? null : a === b;

export async function assessEvidence(
  root: string,
  item: AutofokerItem,
  record: VerifyOutcome,
  options: { trustBaseDir?: string; configPath?: string } = {},
): Promise<EvidenceAssessment> {
  const task = item.task_id ? await new TaskStore(root).inspect(item.task_id) : null;
  const integrity: EvidenceIntegrity =
    record.evidence.ok === false
      ? 'failed'
      : record.integrity === 'missing'
        ? 'missing'
        : record.integrity === 'legacy'
          ? 'legacy'
          : record.evidence.ok === true
            ? 'ok'
            : 'failed';
  const changed = Array.isArray(record.candidate.changed) ? record.candidate.changed : [];
  const changes = classifyChanges({
    changed,
    itemScope: item.scope,
    taskScope: task?.scope.paths ?? [],
    ...(options.configPath ? { configPath: options.configPath } : {}),
  });
  const downgraded: string[] = [];
  if (changes.independent.length) {
    const proven = await unreferenced(root, changes.independent).catch(() => null);
    for (const path of changes.independent) if (!proven?.has(path)) downgraded.push(path);
    if (downgraded.length) {
      changes.independent = changes.independent.filter((p) => !downgraded.includes(p));
      changes.unknown = [...changes.unknown, ...downgraded].sort();
    }
  }
  let policy_changed: boolean | null = null;
  let config_changed: boolean | null = null;
  let commands_changed: boolean | null = null;
  let scope_changed = !task || JSON.stringify([...item.scope].sort()) !== JSON.stringify([...task.scope.paths].sort());
  // Same content tree and no path difference: only HEAD/ref metadata moved, the candidate is unchanged.
  let contentIdentical = record.candidate.equal === true;
  const ref = record.submitted?.sealed?.ref;
  if (integrity === 'ok' && ref) {
    try {
      const sealed = (await loadSealed(join(root, dirname(ref)))).evidence;
      if (
        !contentIdentical &&
        changed.length === 0 &&
        sealed.candidate?.tree &&
        sealed.candidate.tree === record.candidate.tree
      )
        contentIdentical = true;
      if (!task) throw new Error('no task');
      const now = await currentEvidenceInputs(root, task, options.configPath ? { configPath: options.configPath } : {});
      const cmp = (a: boolean | null) => (a === null ? null : !a);
      policy_changed = cmp(same(now.policy_digest, sealed.policy?.digest));
      config_changed = cmp(same(now.config_digest, sealed.config?.digest));
      commands_changed = cmp(same(now.commands_hash, sealed.config?.commands_hash));
      scope_changed ||= sealed.scope_digest !== now.scope_digest;
    } catch {
      // Unreadable sealed evidence or inputs: comparisons stay unknown and require revalidation.
    }
  }

  const reasons: string[] = [];
  if (integrity !== 'ok') reasons.push(`integrity_${integrity}`);
  if (!contentIdentical && changed.length === 0) reasons.push('changes_unknown');
  for (const c of ['related', 'dependency', 'policy', 'config', 'unknown'] as const)
    if (changes[c].length) reasons.push(`${c}_files_changed`);
  if (downgraded.length) reasons.push('independence_unproven');
  if (scope_changed) reasons.push('scope_changed');
  for (const [name, value] of [
    ['policy', policy_changed],
    ['config', config_changed],
    ['commands', commands_changed],
  ] as const)
    if (value !== false) reasons.push(`${name}_${value === null ? 'unknown' : 'changed'}`);
  if (record.results.rerun && record.results.equal === false) reasons.push('results_changed');
  if (record.environment.equal === false) reasons.push('environment_changed');

  let currency: EvidenceCurrency =
    integrity === 'failed'
      ? 'invalid'
      : reasons.length
        ? 'revalidation_required'
        : contentIdentical
          ? 'current'
          : 'current_independent';
  if (currency === 'current_independent') {
    try {
      const mode = await resolveAuthz(root, {
        ...(options.trustBaseDir ? { baseDir: options.trustBaseDir } : {}),
        ...(options.configPath ? { configPath: options.configPath } : {}),
      });
      if (mode.mode === 'enforced') {
        reasons.push('enforced_requires_exact_match');
        currency = 'revalidation_required';
      }
    } catch {
      reasons.push('authority_unknown');
      currency = 'revalidation_required';
    }
  }
  return { integrity, currency, reasons, changes, policy_changed, config_changed, commands_changed, scope_changed };
}
