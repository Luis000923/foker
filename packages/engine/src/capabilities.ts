/**
 * What this project can prove about a change, for each kind of validation, and why. A check that is not there is never
 * a check that passed: it has its own state, and a person or the policy of the project decides what is enough.
 *
 * It reads manifests and runs nothing. A command that is found here is a proposal: only a person adds it to
 * `foker.config.yaml` (a protected path) and trusts it.
 */
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { CheckResult, FokerConfig } from '@foker/schemas';
import { checkState } from './coverage.js';
import { sourceFiles } from './syntax.js';

export const CAPABILITY_STATES = [
  'PASSED',
  'FAILED',
  'NOT_APPLICABLE',
  'NOT_CONFIGURED',
  'TOOLCHAIN_MISSING',
  'REQUIRES_APPROVAL',
  /** Configured, and nobody has run it for this answer. */
  'NOT_EXECUTED',
] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export interface Capability {
  check: string;
  state: CapabilityState;
  /** Checks of `foker.config.yaml` that decide it. */
  by: string[];
  reason: string;
  /** A command that the project declares and nobody has approved. */
  proposal?: { run: string[]; cwd?: string; evidence: string };
}

type Alternatives = NonNullable<FokerConfig['validation']>['alternatives'];
type Definitions = Readonly<Record<string, object | undefined>>;

export const CAPABILITIES = ['syntax', 'typecheck', 'lint', 'test', 'build', 'integration', 'equivalence'] as const;

/** Languages where a wrong type is an error of the compiler: there the absence of a type check is a real hole. */
const TYPED =
  /\.(ts|mts|cts|tsx|vue|svelte|astro|java|kt|kts|cs|vb|fs|go|rs|scala|swift|dart|c|cc|cpp|cxx|h|hpp|hh|hxx|pas|dpr)$/i;
/** Names under which a script gives each validation. The first one that a manifest has is used. */
const SCRIPTS: Readonly<Record<string, readonly string[]>> = {
  typecheck: ['typecheck', 'type-check', 'check-types', 'types', 'tsc'],
  lint: ['lint', 'eslint', 'check:lint', 'cs', 'phpcs', 'phpstan'],
  test: ['test', 'tests', 'unit', 'test:unit', 'phpunit', 'pest'],
  build: ['build', 'compile'],
  integration: ['test:integration', 'integration', 'test:e2e', 'e2e'],
};
/** Commands that a file of a toolchain gives without any script. */
const TOOLCHAINS: readonly [RegExp, Readonly<Record<string, readonly string[]>>][] = [
  [
    /(^|\/)Cargo\.toml$/,
    {
      typecheck: ['cargo', 'check'],
      lint: ['cargo', 'clippy'],
      test: ['cargo', 'test'],
      build: ['cargo', 'build'],
    },
  ],
  [
    /(^|\/)go\.mod$/,
    {
      typecheck: ['go', 'build', './...'],
      lint: ['go', 'vet', './...'],
      test: ['go', 'test', './...'],
      build: ['go', 'build', './...'],
    },
  ],
  [/(^|\/)pom\.xml$/, { typecheck: ['mvn', 'compile'], test: ['mvn', 'test'], build: ['mvn', 'package'] }],
  [
    /(^|\/)build\.gradle(\.kts)?$/,
    { typecheck: ['gradle', 'classes'], test: ['gradle', 'test'], build: ['gradle', 'build'] },
  ],
  [/\.(cs|vb|fs)proj$/i, { typecheck: ['dotnet', 'build'], test: ['dotnet', 'test'], build: ['dotnet', 'build'] }],
  [/(^|\/)tsconfig\.json$/, { typecheck: ['npx', '--no-install', 'tsc', '--noEmit'] }],
  [/(^|\/)(pytest\.ini|conftest\.py)$/, { test: ['python', '-m', 'pytest'] }],
  [/(^|\/)mypy\.ini$/, { typecheck: ['python', '-m', 'mypy', '.'] }],
  [/(^|\/)ruff\.toml$/, { lint: ['python', '-m', 'ruff', 'check'] }],
  [/(^|\/)phpunit(\.dist)?\.xml(\.dist)?$/, { test: ['php', 'vendor/bin/phpunit'] }],
  [/(^|\/)phpstan(\.dist)?\.neon(\.dist)?$/, { lint: ['php', 'vendor/bin/phpstan', 'analyse'] }],
  [/(^|\/)artisan$/, { test: ['php', 'artisan', 'test'] }],
  [/(^|\/)\.rspec$/, { test: ['bundle', 'exec', 'rspec'] }],
];

const LOCKS: readonly [string, string][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

type Proposal = NonNullable<Capability['proposal']>;

/** Commands that the manifests of the project declare for each validation: the ones nearest to the root first. */
async function proposals(root: string, files: readonly string[]): Promise<Map<string, Proposal>> {
  const found = new Map<string, Proposal>();
  const add = (check: string, run: readonly string[], file: string, evidence: string) => {
    const cwd = dirname(file);
    if (!found.has(check)) found.set(check, { run: [...run], ...(cwd === '.' ? {} : { cwd }), evidence });
  };
  const near = [...files].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  for (const file of near) {
    const name = basename(file);
    if (name === 'package.json' || name === 'composer.json') {
      let scripts: Record<string, unknown> = {};
      try {
        scripts = (JSON.parse(await readFile(join(root, file), 'utf8')) as { scripts?: typeof scripts }).scripts ?? {};
      } catch {
        // A manifest that cannot be read proposes nothing.
      }
      const folder = dirname(file) === '.' ? '' : `${dirname(file)}/`;
      const manager =
        name === 'composer.json'
          ? 'composer'
          : (LOCKS.find(([lock]) => near.includes(folder + lock) || near.includes(lock))?.[1] ?? 'npm');
      for (const [check, names] of Object.entries(SCRIPTS)) {
        const script = names.find((n) => {
          const command = scripts[n];
          // The text that `npm init` writes: it always fails, and it tests nothing.
          return typeof command === 'string' ? !/no test specified/i.test(command) : Array.isArray(command);
        });
        if (script) add(check, [manager, 'run', script], file, `${file}:scripts.${script}`);
      }
    }
    for (const [pattern, commands] of TOOLCHAINS)
      if (pattern.test(file)) for (const [check, run] of Object.entries(commands)) add(check, run, file, file);
  }
  return found;
}

/** Built-in checks that give a capability under another name. */
const BUILTIN: Readonly<Record<string, string>> = { syntax: 'syntax' };

/**
 * The state of each wanted validation without running anything. `definitions` are the checks that a person approved;
 * nothing that an agent writes in a manifest turns into one of them.
 */
export async function discoverCapabilities(
  root: string,
  definitions: Definitions,
  wanted: readonly string[] = CAPABILITIES,
): Promise<Capability[]> {
  const { files } = await sourceFiles(root);
  const declared = await proposals(root, files);
  const typed = files.some((f) => TYPED.test(f) && !/\.d\.ts$/i.test(f));
  const code = files.some((f) => extname(f) !== '' && !/\.(md|txt|json|ya?ml|toml|lock|svg|png|jpe?g|ico)$/i.test(f));
  return wanted.map((check): Capability => {
    const own = Object.hasOwn(definitions, check)
      ? [check]
      : Object.entries(definitions)
          .filter(([name, d]) => name.startsWith(`${check}-`) || (d && 'builtin' in d && d.builtin === BUILTIN[check]))
          .map(([name]) => name);
    if (own.length) return { check, state: 'NOT_EXECUTED', by: own, reason: 'configured' };
    if (!code) return { check, state: 'NOT_APPLICABLE', by: [], reason: 'the project has no source code' };
    const proposal = declared.get(check);
    if (proposal)
      return {
        check,
        state: 'REQUIRES_APPROVAL',
        by: [],
        reason: `${proposal.evidence} declares it and nobody has approved it: a person adds it to foker.config.yaml and runs \`foker trust\``,
        proposal,
      };
    if (check === 'typecheck' && !typed)
      return { check, state: 'NOT_APPLICABLE', by: [], reason: 'no file is in a language with static types' };
    if (check === 'equivalence')
      return {
        check,
        state: 'NOT_APPLICABLE',
        by: [],
        reason: 'it belongs to a migration: `foker migrate --verify`',
      };
    return { check, state: 'NOT_CONFIGURED', by: [], reason: 'no manifest declares a command for it' };
  });
}

/** Adds what a run said to the capabilities that had not been executed. */
export function withResults(
  capabilities: readonly Capability[],
  definitions: Definitions,
  results: readonly CheckResult[],
): Capability[] {
  return capabilities.map((c) => {
    if (c.state !== 'NOT_EXECUTED') return c;
    const states = results
      .filter((r) => c.by.includes(r.check))
      .map((r) => checkState(definitions[r.check] as { run?: string[] } | undefined, r));
    if (states.length < c.by.length) return c;
    if (states.includes('FAILED')) return { ...c, state: 'FAILED', reason: c.by.join(', ') };
    if (states.some((s) => s !== 'PASSED')) return { ...c, state: 'TOOLCHAIN_MISSING', reason: c.by.join(', ') };
    return { ...c, state: 'PASSED', reason: c.by.join(', ') };
  });
}

export interface RequiredChecks {
  /** Checks to run: the configured ones, and the alternatives of the others. */
  run: string[];
  /** Wanted checks that the project does not have under that name. */
  absent: (Capability & { alternatives: string[] })[];
}

/** Separates the checks that a skill wants by what the project has. Alternatives come from the policy, never from here. */
export async function requiredChecks(
  root: string,
  validation: { checks?: Definitions | undefined; alternatives?: Alternatives | undefined },
  wanted: readonly string[],
): Promise<RequiredChecks> {
  const definitions = validation.checks ?? {};
  const missing = wanted.filter((name) => !Object.hasOwn(definitions, name));
  if (!missing.length) return { run: [...wanted], absent: [] };
  const absent = (await discoverCapabilities(root, definitions, missing)).map((c) => {
    // `lint-ruff` or a built-in with another name gives the same validation.
    const accepted = c.by.length ? c.by : (validation.alternatives?.[c.check] ?? []);
    // All of them count: a list that names a check that does not exist accepts nothing.
    const alternatives = accepted.every((n) => Object.hasOwn(definitions, n)) ? accepted : [];
    return { ...c, alternatives };
  });
  return {
    run: [
      ...new Set([...wanted.filter((n) => Object.hasOwn(definitions, n)), ...absent.flatMap((c) => c.alternatives)]),
    ],
    absent,
  };
}
