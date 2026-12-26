import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitDirtyFiles, loadConfig, loadSkill, matchGlobs, requiredChecks, trustPreflight } from '@foker/engine';
import { stringify } from 'yaml';
import type { Migration } from './run.js';

/**
 * What only a person can do, told before the work and not when a task is submitted. Foker does none of it: it neither
 * commits, nor trusts, nor writes the configuration for the person.
 */
export interface Readiness {
  /**
   * The command that installs the dependencies, or null. Git does not copy `node_modules`, and a Node project runs Foker
   * from there: until then neither its MCP server nor its hooks start in the workspace, and nothing says so.
   */
  install: string | null;
  /** Protected files that are not in a commit: every task of the workspace would stop at them. */
  uncommitted: string[];
  /** The command that gives trust, or null when nothing is missing. */
  trust: string | null;
  /** Checks that the skills of the plan ask for, that the project lacks and that no alternative of its policy covers. */
  absent: { check: string; state: string; reason: string }[];
  /** Lines for `foker.config.yaml` with the commands that the project already declares. */
  proposal: string | null;
  ready: boolean;
}

const INSTALL: readonly [string, string][] = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install'],
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'],
  ['package-lock.json', 'npm ci'],
];

async function missingInstall(place: string): Promise<string | null> {
  const text = await readFile(join(place, 'package.json'), 'utf8').catch(() => '');
  if (!/"@foker\/(cli|install)"\s*:/.test(text)) return null;
  if (existsSync(join(place, 'node_modules', '.bin', 'foker')) || existsSync(join(place, '.pnp.cjs'))) return null;
  return INSTALL.find(([lock]) => existsSync(join(place, lock)))?.[1] ?? 'npm install';
}

export async function migrationReadiness(m: Migration, trustBaseDir?: string): Promise<Readiness | null> {
  const place = m.workspace?.path;
  if (!place) return null;
  const loaded = await loadConfig(place);
  const wanted = new Set<string>();
  for (const name of new Set(m.plan.increments.flatMap((i) => i.skills.slice(0, 1)))) {
    const skill = await loadSkill(place, name).catch(() => undefined);
    for (const check of skill?.manifest.validation.checks ?? []) wanted.add(check);
  }
  const { absent } = await requiredChecks(place, loaded.config.validation, [...wanted]);
  const open = absent.filter((c) => c.state !== 'NOT_APPLICABLE' && !c.alternatives.length);
  const commands = Object.fromEntries(
    open.flatMap((c) =>
      c.proposal ? [[c.check, { run: c.proposal.run, ...(c.proposal.cwd ? { cwd: c.proposal.cwd } : {}) }]] : [],
    ),
  );
  const uncommitted = (await gitDirtyFiles(place)).filter((p) => matchGlobs(p, loaded.policy.protected_paths));
  const trust = await trustPreflight(place, trustBaseDir ? { trustBaseDir } : {});
  const install = await missingInstall(place);
  return {
    install,
    uncommitted,
    trust: trust.human_required ? trust.fix : null,
    absent: open.map(({ check, state, reason }) => ({ check, state, reason })),
    proposal: Object.keys(commands).length ? stringify({ validation: { checks: commands } }) : null,
    ready: !install && !uncommitted.length && !trust.human_required && !open.length,
  };
}
