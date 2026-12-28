import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileHash, HOOKS_REVISION, type InstallState, STATE_FILE, sha256 } from './state.js';

/**
 * Light SessionStart path: only node built-ins, no Foker engine. It decides from local files whether the context
 * computed last time is still valid, so an unchanged session loads no CLI, writes nothing and prints a cached block.
 */

function trustStorePath(env: NodeJS.ProcessEnv): string {
  const base =
    process.platform === 'win32'
      ? (env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
      : (env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'));
  return join(base, 'foker', 'trust.json');
}

/** Every file in the sync manifest still exists (stat only; hand edits are preserved on purpose). */
export function managedFilesPresent(root: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'foker', 'sync-manifest.json'), 'utf8')) as {
      files?: Record<string, unknown>;
    };
    return Object.keys(manifest.files ?? {}).every((p) => existsSync(join(root, p)));
  } catch {
    return false;
  }
}

/** Units of a migration that are not closed, in the backlog of this folder. Its files stay after the end, so they say nothing. */
/** The first unit of a migration that is not closed, and whether an agent already holds it. */
export function openMigration(root: string): { id: string | null; held: boolean } | null {
  try {
    const { items } = JSON.parse(readFileSync(join(root, '.foker', 'autofoker', 'state.json'), 'utf8')) as {
      items?: { id?: string; title?: string; status?: string }[];
    };
    const open = (items ?? []).filter(
      (i) => /^MIG-\d{4} /.test(i.title ?? '') && !['done', 'cancelled'].includes(i.status ?? ''),
    );
    const unit = open.find((i) => i.status === 'claimed') ?? open.find((i) => i.status === 'pending') ?? open[0];
    // The text goes to an agent: only an id with the form of one, and only of a unit that can be taken.
    const usable = ['claimed', 'pending'].includes(unit?.status ?? '') && /^[A-Z]+\d+$/.test(unit?.id ?? '');
    return unit ? { id: usable ? (unit.id as string) : null, held: unit.status === 'claimed' } : null;
  } catch {
    return null;
  }
}

/**
 * Cache key of the session context: installer version, config bytes, presence of managed files, the trust
 * store's size and mtime (running `foker trust` changes it), the person's language and whether a migration is open. Any change recomputes the context.
 */
export function sessionKey(root: string, env: NodeJS.ProcessEnv, version: string): string | undefined {
  const config = fileHash(join(root, 'foker.config.yaml'));
  if (!config || !managedFilesPresent(root)) return undefined;
  const store = trustStorePath(env);
  let trust = `${store}:none`;
  try {
    const s = statSync(store);
    trust = `${store}:${s.size}:${s.mtimeMs}`;
  } catch {
    // No trust store yet.
  }
  // Files that feed the effective-command binding (ADR-056): a change can make trust stale.
  return sha256(
    `${version}\n${config}\n${trust}\n${bindingFilesKey(root)}\n${fileHash(join(root, '.foker', 'personal.json')) ?? ''}\n${JSON.stringify(openMigration(root))}`,
  );
}

/** Root files read by the command binding (package manager config and workspace layout). */
const BINDING_ROOT_FILES = ['package.json', '.npmrc', '.yarnrc', '.yarnrc.yml', 'pnpm-workspace.yaml'];

/**
 * Workspace directories named by `pnpm-workspace.yaml` or `package.json#workspaces`, read cheaply: an exact path
 * or a one-level `dir/*` pattern. Other patterns are skipped here; the submit-time trust check still covers them.
 */
function workspaceDirs(root: string): string[] {
  const patterns: string[] = [];
  try {
    const yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
    for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)) if (m[1]) patterns.push(m[1]);
  } catch {
    // No pnpm workspace.
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? []);
    for (const p of ws) if (typeof p === 'string') patterns.push(p);
  } catch {
    // No or unreadable package.json: its own hash already reflects that.
  }
  const dirs = new Set<string>();
  for (const raw of patterns) {
    const pattern = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pattern || pattern.startsWith('!') || pattern.includes('..')) continue;
    if (!/[*?{[]/.test(pattern)) dirs.add(pattern);
    else if (/^[^*?{[]+\/\*$/.test(pattern)) {
      const parent = pattern.slice(0, -2);
      try {
        for (const e of readdirSync(join(root, parent), { withFileTypes: true }))
          if (e.isDirectory()) dirs.add(`${parent}/${e.name}`);
      } catch {
        // Missing directory: nothing to read.
      }
    }
  }
  return [...dirs].sort();
}

/** Hash of the binding's root files and workspace manifests: any edit recomputes the session context. */
export function bindingFilesKey(root: string): string {
  const files = [...BINDING_ROOT_FILES, ...workspaceDirs(root).map((d) => `${d}/package.json`)];
  return sha256(files.map((f) => `${f}=${fileHash(join(root, f)) ?? 'none'}`).join('\n'));
}

export function cachedSession(root: string, env: NodeJS.ProcessEnv, version: string): string | undefined {
  let state: InstallState;
  try {
    state = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8')) as InstallState;
  } catch {
    return undefined;
  }
  if (state.stage !== 'complete' || state.version !== version || !state.session) return undefined;
  if (state.hooks_revision !== HOOKS_REVISION) return undefined;
  return sessionKey(root, env, version) === state.session.key ? state.session.context : undefined;
}
