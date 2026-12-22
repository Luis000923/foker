import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileHash, type InstallState, STATE_FILE, sha256 } from './state.js';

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

/**
 * Cache key of the session context: installer version, config bytes, presence of managed files and the trust
 * store's size and mtime (running `foker trust` changes it). Any change recomputes the context.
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
  // package.json scripts feed the effective-command binding (ADR-056): a change can make trust stale.
  const pkg = fileHash(join(root, 'package.json')) ?? 'none';
  return sha256(`${version}\n${config}\n${trust}\n${pkg}`);
}

export function cachedSession(root: string, env: NodeJS.ProcessEnv, version: string): string | undefined {
  let state: InstallState;
  try {
    state = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8')) as InstallState;
  } catch {
    return undefined;
  }
  if (state.stage !== 'complete' || state.version !== version || !state.session) return undefined;
  return sessionKey(root, env, version) === state.session.key ? state.session.context : undefined;
}
