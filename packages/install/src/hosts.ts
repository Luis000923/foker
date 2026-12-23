import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { detectHosts, HOST_IDS, type HostId } from '@foker/integrations';

/**
 * Environment variables that a host sets for the commands it runs. They prove the current process was started
 * by that host; a configuration directory alone never does. Only presence is read, never the value of a
 * credential. Hosts without a documented signal are absent on purpose.
 */
export const ACTIVE_SIGNALS: readonly { host: HostId; env: string }[] = [
  { host: 'claude-code', env: 'CLAUDECODE' },
  { host: 'codex', env: 'CODEX_SANDBOX_NETWORK_DISABLED' },
  { host: 'codex', env: 'CODEX_SANDBOX' },
  { host: 'opencode', env: 'OPENCODE' },
];

/** Executables looked up on PATH to report "installed" (informative only: it never selects a host). */
const EXECUTABLES: Record<HostId, string[]> = {
  'claude-code': ['claude'],
  codex: ['codex'],
  opencode: ['opencode'],
  // The CLI is `agy` (the name doctor uses); `antigravity` launches the application.
  antigravity: ['antigravity', 'agy'],
};

export function parseHosts(value: string): HostId[] {
  const raw = value
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const unknown = raw.filter((h) => !(HOST_IDS as readonly string[]).includes(h));
  if (unknown.length) throw new Error(`unknown host: ${unknown.join(', ')} (supported: ${HOST_IDS.join(', ')})`);
  return [...new Set(raw as HostId[])].sort();
}

export function activeHosts(env: NodeJS.ProcessEnv): HostId[] {
  return [...new Set(ACTIVE_SIGNALS.filter((s) => env[s.env] !== undefined).map((s) => s.host))].sort();
}

export function installedHosts(env: NodeJS.ProcessEnv): HostId[] {
  const dirs = (env['PATH'] ?? '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  return HOST_IDS.filter((host) =>
    EXECUTABLES[host].some((bin) => dirs.some((dir) => exts.some((ext) => existsSync(join(dir, bin + ext))))),
  );
}

export interface HostReport {
  installed: HostId[];
  configured: HostId[];
  active: HostId[];
}

export function reportHosts(root: string, env: NodeJS.ProcessEnv, configTargets: HostId[] = []): HostReport {
  const configured = [...new Set([...configTargets, ...detectHosts((path) => existsSync(join(root, path)))])].sort();
  return { installed: installedHosts(env), configured, active: activeHosts(env) };
}

/**
 * Hosts to configure. Explicit choice wins. Otherwise the union of configured and active hosts, then the hosts
 * whose executable is installed. With no signal at all every supported host is prepared: Codex, OpenCode and Antigravity have no verified pre-message hook, so
 * the agent the user opens next must already find its files.
 */
export function selectTargets(
  report: HostReport,
  explicit: HostId[] = [],
): { targets: HostId[]; source: 'explicit' | 'detected' | 'installed' | 'all' } {
  if (explicit.length) return { targets: explicit, source: 'explicit' };
  const detected = [...new Set([...report.configured, ...report.active])].sort();
  if (detected.length) return { targets: detected, source: 'detected' };
  // No project or session signal: the agents installed on this machine are the best local evidence of which one
  // the developer will open. Hosts can be added later on demand with --host.
  if (report.installed.length) return { targets: [...report.installed].sort(), source: 'installed' };
  return { targets: [...HOST_IDS].sort(), source: 'all' };
}
