/**
 * Secret protection diagnosis of `foker doctor` (issue #24). It reads only files of the project and of Foker, never
 * the global configuration of a host: what cannot be known from them is `unknown`, never `active`.
 */

import { constants, existsSync } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { MessageLanguage } from '@foker/autofoker';
import { versionInfo } from '@foker/core';
import { resolveConfig, TrustStore } from '@foker/engine';
import {
  detectHosts,
  type HostId,
  type Launcher,
  OPENCODE_PLUGIN_PATH,
  planHost,
  RUNNER_PATH,
  runnerSource,
  runtimeDir,
  type SyncInput,
} from '@foker/integrations';
import { parse } from 'yaml';

export type ProtectionState = 'active' | 'inactive' | 'incomplete' | 'unknown';

export interface Mechanism {
  id: string;
  state: ProtectionState;
  reason: string;
  /** Command or step that fixes it. */
  fix?: string;
}

export interface HostProtection {
  host: string;
  mechanisms: Mechanism[];
}

export interface SecretProtection {
  notice: string;
  hosts: HostProtection[];
  other_hosts: string;
  fail_open: string;
  mechanisms: Mechanism[];
}

export interface PolicyInput {
  targets: string[];
  policy: { secret_globs: string[]; protected_paths: string[]; launcher?: Launcher | undefined };
}

type Say = (es: string, en: string) => string;

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_STATE_ENTRIES = 5000;

type ProjectFile = { text: string } | { problem: 'missing' | 'outside' | 'unreadable' };

const absent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A file of the project, opened once. One that links out of the project is not read. */
async function projectFile(root: string, path: string): Promise<ProjectFile> {
  try {
    const real = await realpath(join(root, path));
    const local = relative(await realpath(root), real);
    if (isAbsolute(local) || local.split(/[\\/]/)[0] === '..') return { problem: 'outside' };
    // Non-blocking: opening a FIFO must not hang doctor.
    const handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return { problem: 'unreadable' };
      return { text: await handle.readFile('utf8') };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { problem: absent(error) ? 'missing' : 'unreadable' };
  }
}

/** Why a file that exists was not read. */
const notRead = (path: string, problem: 'outside' | 'unreadable', t: Say) =>
  problem === 'outside'
    ? t(`${path} enlaza fuera del proyecto y no se lee`, `${path} links outside the project and is not read`)
    : t(`${path} no se puede leer`, `${path} cannot be read`);

type Doc = Record<string, unknown>;
const isDoc = (value: unknown): value is Doc => typeof value === 'object' && value !== null && !Array.isArray(value);
const at = (doc: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((node, key) => (isDoc(node) ? node[key] : undefined), doc);

interface JsonFile {
  state: 'ok' | 'missing' | 'invalid' | 'outside' | 'unreadable';
  doc: Doc;
}

async function jsonFile(root: string, path: string): Promise<JsonFile> {
  const file = await projectFile(root, path);
  if ('problem' in file) return { state: file.problem, doc: {} };
  try {
    const doc: unknown = JSON.parse(file.text);
    return isDoc(doc) ? { state: 'ok', doc } : { state: 'invalid', doc: {} };
  } catch {
    return { state: 'invalid', doc: {} };
  }
}

interface HookGroup {
  matcher?: string;
  hooks: Doc[];
}
const groups = (value: unknown): HookGroup[] =>
  (Array.isArray(value) ? value : []).filter(isDoc).map((g) => ({
    ...(typeof g['matcher'] === 'string' ? { matcher: g['matcher'] } : {}),
    hooks: (Array.isArray(g['hooks']) ? g['hooks'] : []).filter(isDoc),
  }));

function matches(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

/** The hooks `foker sync` would write for a host, taken from the adapter so this never drifts from it. */
function expected(host: HostId, policy: PolicyInput['policy']) {
  const input: SyncInput = {
    targets: [host],
    skills: [],
    roles: [],
    protectedPaths: policy.protected_paths,
    secretGlobs: policy.secret_globs,
    ...(policy.launcher === 'external'
      ? { launcher: { kind: 'external' as const, version: versionInfo().coreVersion } }
      : {}),
  };
  return planHost(host, input);
}

const HOOK_FILES: Partial<Record<HostId, { file: string; path: string[] }>> = {
  'claude-code': { file: '.claude/settings.json', path: ['hooks', 'PreToolUse'] },
  codex: { file: '.codex/hooks.json', path: ['hooks', 'PreToolUse'] },
  antigravity: { file: '.agents/hooks.json', path: ['foker-policy', 'PreToolUse'] },
};

function expectedGroup(host: HostId, policy: PolicyInput['policy']): HookGroup | undefined {
  const target = HOOK_FILES[host];
  for (const item of target ? expected(host, policy) : []) {
    if (item.kind !== 'json' || item.path !== target?.file) continue;
    const listed = item.arrays.find((a) => a.pointer.join('/') === target.path.join('/'));
    const owned = item.set.find((s) => s.pointer[0] === target.path[0]);
    const found = groups(listed ? listed.values : at(owned?.value, ...target.path.slice(1)));
    if (found[0]) return found[0];
  }
  return undefined;
}

const sync = (host: HostId) => `foker sync --target ${host}`;

/** The hook as written in the project: installed, complete, unedited and enabled. */
async function hookFile(root: string, host: HostId, policy: PolicyInput['policy'], t: Say): Promise<Mechanism> {
  const id = 'tool-hook';
  const target = HOOK_FILES[host] as { file: string; path: string[] };
  const want = expectedGroup(host, policy) as HookGroup;
  const command = String(want.hooks[0]?.['command']);
  const { state, doc } = await jsonFile(root, target.file);
  const missing: Mechanism = {
    id,
    state: 'inactive',
    reason: t(`no hay hook de Foker en ${target.file}`, `no Foker hook in ${target.file}`),
    fix: sync(host),
  };
  if (state === 'outside' || state === 'unreadable')
    return { id, state: 'unknown', reason: notRead(target.file, state, t) };
  if (state === 'invalid')
    return {
      id,
      state: 'incomplete',
      reason: t(`${target.file} no es un objeto JSON válido`, `${target.file} is not a valid JSON object`),
      fix: t(`Corrige ${target.file} y ejecuta ${sync(host)}`, `Fix ${target.file} and run ${sync(host)}`),
    };
  if (host === 'claude-code') {
    const local = (await jsonFile(root, '.claude/settings.local.json')).doc['disableAllHooks'];
    if ((local ?? doc['disableAllHooks']) === true) {
      const file = local === true ? '.claude/settings.local.json' : target.file;
      return {
        id,
        state: 'inactive',
        reason: t(`disableAllHooks está activo en ${file}`, `disableAllHooks is set in ${file}`),
        fix: t(`Quita "disableAllHooks" de ${file}`, `Remove "disableAllHooks" from ${file}`),
      };
    }
  }
  const all = groups(at(doc, ...target.path));
  const ours = all.filter((g) => g.hooks.some((h) => h['command'] === command));
  if (!ours.length) {
    const edited = all
      .flatMap((g) => g.hooks)
      .some((h) => String(h['command']).includes(`policy check --hook ${host}`));
    if (!edited) return missing;
    return {
      id,
      state: 'incomplete',
      // The command is not printed: a hand-edited one can carry a credential.
      reason: t(
        `el comando del hook en ${target.file} no es el que genera Foker`,
        `the hook command in ${target.file} is not the one Foker generates`,
      ),
      fix: t(
        `Quita esa entrada de ${target.file} y ejecuta ${sync(host)}`,
        `Remove that entry from ${target.file} and run ${sync(host)}`,
      ),
    };
  }
  const uncovered = (want.matcher ?? '')
    .split('|')
    .filter(Boolean)
    .filter((tool) => !ours.some((g) => matches(g.matcher, tool.replace('.*', 'x'))));
  if (uncovered.length)
    return {
      id,
      state: 'incomplete',
      reason: t(`el matcher no cubre: ${uncovered.join(', ')}`, `the matcher does not cover: ${uncovered.join(', ')}`),
      fix: t(
        `Quita la entrada de Foker de ${target.file} y ejecuta ${sync(host)}`,
        `Remove the Foker entry from ${target.file} and run ${sync(host)}`,
      ),
    };
  const wanted = want.hooks[0] as Doc;
  const changed = ours
    .flatMap((g) => g.hooks)
    .filter((h) => h['command'] === command)
    .flatMap((h) => Object.keys(h).filter((key) => h[key] !== wanted[key]));
  const extra =
    host === 'antigravity' ? Object.keys(at(doc, 'foker-policy') as Doc).filter((k) => k !== 'PreToolUse') : [];
  if (changed.length || extra.length)
    return {
      id,
      state: 'unknown',
      reason: t(
        `la entrada del hook tiene opciones que Foker no genera: ${[...changed, ...extra].join(', ')}`,
        `the hook entry has options Foker does not generate: ${[...changed, ...extra].join(', ')}`,
      ),
      fix: t(`Revisa ${target.file}`, `Review ${target.file}`),
    };
  return { id, state: 'active', reason: target.file };
}

async function openCodePlugin(root: string, policy: PolicyInput['policy'], t: Say): Promise<Mechanism> {
  const id = 'tool-hook';
  const planned = expected('opencode', policy).find((i) => i.kind === 'file' && i.path === OPENCODE_PLUGIN_PATH);
  const file = await projectFile(root, OPENCODE_PLUGIN_PATH);
  if ('problem' in file && file.problem !== 'missing')
    return { id, state: 'unknown', reason: notRead(OPENCODE_PLUGIN_PATH, file.problem, t) };
  if ('problem' in file)
    return {
      id,
      state: 'inactive',
      reason: t(`falta el plugin ${OPENCODE_PLUGIN_PATH}`, `the plugin ${OPENCODE_PLUGIN_PATH} is missing`),
      fix: sync('opencode'),
    };
  const { text } = file;
  if (planned?.kind === 'file' && text.replaceAll('\r\n', '\n') !== planned.content)
    return {
      id,
      state: 'incomplete',
      reason: t(
        `${OPENCODE_PLUGIN_PATH} no es el que genera esta versión de Foker`,
        `${OPENCODE_PLUGIN_PATH} is not the one this Foker version generates`,
      ),
      fix: `${sync('opencode')} --force`,
    };
  return { id, state: 'active', reason: OPENCODE_PLUGIN_PATH };
}

/** Directories from the project up to the repository that holds it: where `npx` and the plugin find the project's copy. */
function upward(root: string): string[] {
  const dirs = [resolve(root)];
  for (let dir = dirs[0] as string; !existsSync(join(dir, '.git')) && dirname(dir) !== dir; dir = dirname(dir))
    dirs.push(dirname(dir));
  return existsSync(join(dirs.at(-1) as string, '.git')) ? dirs : [dirs[0] as string];
}

function onPath(root: string, env: NodeJS.ProcessEnv, name: string): boolean {
  const windows = name === 'node' ? ['node.exe'] : [`${name}.cmd`, `${name}.exe`];
  const names = process.platform === 'win32' ? windows : [name];
  return (env['PATH'] ?? env['Path'] ?? '').split(delimiter).some((dir) => {
    if (!isAbsolute(dir)) return false;
    const local = relative(root, dir);
    const inside = !isAbsolute(local) && local.split(/[\\/]/)[0] !== '..';
    return !inside && names.some((file) => existsSync(join(dir, file)));
  });
}

/** What the hook would run. `undefined` when the project holds the copy of this same version. */
async function binaryProblem(
  root: string,
  host: HostId,
  env: NodeJS.ProcessEnv,
  t: Say,
): Promise<Omit<Mechanism, 'id'> | undefined> {
  const npx = host !== 'opencode';
  // The OpenCode plugin starts the check with the node of PATH (OpenCode runs on its own runtime).
  if (!npx && !onPath(root, env, 'node'))
    return {
      state: 'inactive',
      reason: t(
        'node no está en PATH: el plugin no puede ejecutar la comprobación y la llamada pasa',
        'node is not on PATH: the plugin cannot run the check and the call goes through',
      ),
      fix: t('Instala Node.js y añádelo al PATH', 'Install Node.js and add it to PATH'),
    };
  const install = t(
    'Instala @foker/cli como devDependency del proyecto',
    'Install @foker/cli as a project devDependency',
  );
  if (npx && !onPath(root, env, 'npx'))
    return {
      state: 'inactive',
      reason: t('npx no está en PATH: el hook no puede arrancar', 'npx is not on PATH: the hook cannot start'),
      fix: t('Instala Node.js con npm y añádelo al PATH', 'Install Node.js with npm and add it to PATH'),
    };
  let shim = false;
  for (const dir of upward(root)) {
    const pkg = join(dir, 'node_modules', '@foker', 'cli');
    shim ||= ['foker', 'foker.cmd'].some((name) => existsSync(join(dir, 'node_modules', '.bin', name)));
    let manifest: string;
    try {
      manifest = await readFile(join(pkg, 'package.json'), 'utf8');
    } catch (error) {
      if (absent(error)) continue;
      return {
        state: 'unknown',
        reason: t('no se puede leer el package.json de @foker/cli', 'the package.json of @foker/cli cannot be read'),
      };
    }
    if (!existsSync(join(pkg, 'dist', 'bin.js')))
      return {
        state: 'inactive',
        reason: t('@foker/cli está sin dist/bin.js', '@foker/cli has no dist/bin.js'),
        fix: install,
      };
    let version = '';
    try {
      version = String((JSON.parse(manifest) as Doc)['version']);
    } catch {
      // Reported as a different version.
    }
    const running = versionInfo().coreVersion;
    if (version !== running)
      return {
        state: 'incomplete',
        reason: t(
          `el hook usaría @foker/cli ${version || '?'}, distinto del que ejecuta doctor (${running})`,
          `the hook would use @foker/cli ${version || '?'}, not the version running doctor (${running})`,
        ),
        fix: t(
          `Alinea @foker/cli a ${running} y ejecuta foker sync`,
          `Align @foker/cli to ${running} and run foker sync`,
        ),
      };
    if (npx && !shim)
      return {
        state: 'incomplete',
        reason: t('no hay node_modules/.bin/foker', 'there is no node_modules/.bin/foker'),
        fix: install,
      };
    return undefined;
  }
  if (npx && shim)
    return {
      state: 'incomplete',
      reason: t(
        'node_modules/.bin/foker no pertenece a @foker/cli',
        'node_modules/.bin/foker does not belong to @foker/cli',
      ),
      fix: install,
    };
  if (npx && onPath(root, env, 'foker'))
    return {
      state: 'unknown',
      reason: t(
        'sin copia en el proyecto; hay un foker en PATH cuya versión no se comprueba',
        'no copy in the project; there is a foker on PATH whose version is not checked',
      ),
      fix: install,
    };
  return {
    state: 'inactive',
    reason: t(
      'no se encuentra @foker/cli: el hook no puede ejecutarse y la llamada pasa',
      '@foker/cli is not found: the hook cannot run and the call goes through',
    ),
    fix: install,
  };
}

/** The same for a project that starts Foker from the folder of the person (ADR-066). */
async function externalProblem(
  root: string,
  host: HostId,
  env: NodeJS.ProcessEnv,
  t: Say,
): Promise<Omit<Mechanism, 'id'> | undefined> {
  if (!onPath(root, env, 'node'))
    return {
      state: 'inactive',
      reason: t('node no está en PATH: el hook no puede arrancar', 'node is not on PATH: the hook cannot start'),
      fix: t('Instala Node.js y añádelo al PATH', 'Install Node.js and add it to PATH'),
    };
  const version = versionInfo().coreVersion;
  const runner = await projectFile(root, RUNNER_PATH);
  if (!('text' in runner) || runner.text.replaceAll('\r\n', '\n') !== runnerSource(version))
    return {
      state: 'incomplete',
      reason: t(
        `${RUNNER_PATH} falta o no es el que genera esta versión de Foker`,
        `${RUNNER_PATH} is missing or is not the one this Foker version generates`,
      ),
      fix: sync(host),
    };
  if (existsSync(join(runtimeDir(env), version, 'node_modules', '@foker', 'cli', 'dist', 'bin.js'))) return undefined;
  return {
    state: 'inactive',
    reason: t(
      `Foker ${version} no está instalado en este equipo: el hook no puede ejecutarse y la llamada pasa`,
      `Foker ${version} is not installed on this computer: the hook cannot run and the call goes through`,
    ),
    fix: `npx @foker/install@${version}`,
  };
}

/** What the host still needs from a person, which no project file records. */
function approval(host: HostId, t: Say): { reason: string; fix: string } | undefined {
  if (host === 'claude-code')
    return {
      reason: t(
        'escrito en el proyecto; Claude Code solo lo ejecuta en una carpeta confiada y sus ajustes globales o gestionados (que Foker no lee) pueden desactivarlo',
        'written in the project; Claude Code runs it only in a trusted folder and its user or managed settings (not read by Foker) can disable it',
      ),
      fix: t(
        'Abre Claude Code en la raíz del proyecto y revisa /hooks',
        'Open Claude Code at the project root and check /hooks',
      ),
    };
  if (host === 'codex')
    return {
      reason: t(
        'escrito en el proyecto; Codex lo omite sin avisar hasta que una persona lo confía, y Foker no puede verlo',
        'written in the project; Codex skips it silently until a person trusts it, which Foker cannot see',
      ),
      fix: t(
        'Confía en el hook en /hooks dentro de Codex (tras cada cambio)',
        'Trust the hook in /hooks inside Codex (after every change)',
      ),
    };
  if (host === 'antigravity')
    return {
      reason: t(
        'escrito en el proyecto; Antigravity solo carga hooks de carpetas confiadas, y Foker no puede verlo',
        'written in the project; Antigravity loads hooks of trusted folders only, which Foker cannot see',
      ),
      fix: t('Confía en la carpeta dentro de Antigravity', 'Trust the folder inside Antigravity'),
    };
  return undefined;
}

async function toolHook(
  root: string,
  host: HostId,
  input: PolicyInput,
  env: NodeJS.ProcessEnv,
  t: Say,
): Promise<Mechanism> {
  const file =
    host === 'opencode' ? await openCodePlugin(root, input.policy, t) : await hookFile(root, host, input.policy, t);
  if (file.state !== 'active') return file;
  const binary =
    input.policy.launcher === 'external'
      ? await externalProblem(root, host, env, t)
      : await binaryProblem(root, host, env, t);
  if (binary) return { id: file.id, ...binary };
  const pending = approval(host, t);
  return pending ? { id: file.id, state: 'unknown', ...pending } : file;
}

const isWildcardFor = (pattern: string, name: string): boolean => {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${source}$`).test(name);
};

/** Whether a rule value only denies. */
const onlyDenies = (value: unknown): boolean =>
  value === 'deny' || (isDoc(value) && Object.values(value).every((v) => v === 'deny'));

/** Whether the `permission` or `tools` block of an agent can let a read through: it wins over the project rules. */
function agentAllowsRead(agent: unknown): boolean {
  if (!isDoc(agent)) return false;
  if (at(agent, 'tools', 'read') === true) return true;
  const permission = agent['permission'];
  if (permission === undefined) return false;
  if (!isDoc(permission)) return permission !== 'deny';
  return Object.entries(permission).some(([key, value]) => isWildcardFor(key, 'read') && !onlyDenies(value));
}

const AGENT_DIRS = ['.opencode/agents', '.opencode/agent', '.opencode/modes', '.opencode/mode'];
const UNREAD_CONFIGS = ['opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];

/** Agents of the project whose own rules can override the read denials, and the ones that cannot be read. */
async function openCodeAgents(root: string, doc: Doc): Promise<{ allow: string[]; unread: string[] }> {
  const allow: string[] = [];
  const unread = UNREAD_CONFIGS.filter((path) => existsSync(join(root, path)));
  for (const key of ['agent', 'mode']) {
    const agents = doc[key];
    for (const [name, agent] of Object.entries(isDoc(agents) ? agents : {}))
      if (agentAllowsRead(agent)) allow.push(`opencode.json ${key}.${name}`);
  }
  for (const dir of AGENT_DIRS) {
    let names: string[];
    try {
      names = await readdir(join(root, dir), { recursive: true });
    } catch (error) {
      if (!absent(error)) unread.push(dir);
      continue;
    }
    for (const name of names.filter((n) => n.endsWith('.md')).sort()) {
      const path = `${dir}/${name.replaceAll('\\', '/')}`;
      const file = await projectFile(root, path);
      if ('problem' in file) {
        unread.push(path);
        continue;
      }
      const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(file.text);
      try {
        if (header && agentAllowsRead(parse(header[1] as string))) allow.push(path);
      } catch {
        unread.push(path);
      }
    }
  }
  return { allow, unread };
}

/** Rules of `opencode.json` that can cancel a read denial: any non-deny one Foker did not write, or out of order. */
function openCodeOverrides(doc: Doc, rules: [string, unknown][]): string[] {
  const permission = doc['permission'];
  if (!isDoc(permission)) return [];
  const read = permission['read'];
  const found: string[] = [];
  const generated = new Map(rules);
  const order = rules.map(([glob]) => glob);
  let last = -1;
  for (const [glob, value] of Object.entries(isDoc(read) ? read : {})) {
    if (generated.get(glob) === value) {
      const index = order.indexOf(glob);
      if (index < last) found.push(`permission.read."${glob}"`);
      last = Math.max(last, index);
    } else if (value !== 'deny' && !generated.has(glob)) found.push(`permission.read."${glob}"`);
  }
  const keys = Object.keys(permission);
  for (const key of keys.slice(keys.indexOf('read') + 1))
    if (isWildcardFor(key, 'read') && !onlyDenies(permission[key])) found.push(`permission."${key}"`);
  return found;
}

/** Read rules the host applies by itself to its file tools. */
async function readRules(
  root: string,
  host: HostId,
  policy: PolicyInput['policy'],
  t: Say,
): Promise<Mechanism | undefined> {
  if (host !== 'claude-code' && host !== 'opencode') return undefined;
  const id = 'read-deny';
  const file = host === 'claude-code' ? '.claude/settings.json' : 'opencode.json';
  const planned = expected(host, policy).find((i) => i.kind === 'json' && i.path === file);
  if (planned?.kind !== 'json') return undefined;
  const { state, doc } = await jsonFile(root, file);
  if (state === 'outside' || state === 'unreadable') return { id, state: 'unknown', reason: notRead(file, state, t) };
  let wanted: string[];
  let missing: string[];
  /** A wanted rule is there with another value: plain `foker sync` refuses to replace a hand edit. */
  let edited = false;
  let overridden: string[] = [];
  let unread: string[] = [];
  if (host === 'claude-code') {
    wanted = planned.arrays
      .flatMap((a) => (a.pointer.join('/') === 'permissions/deny' ? a.values : []))
      .map(String)
      .filter((rule) => rule.startsWith('Read('));
    const present = at(doc, 'permissions', 'deny');
    missing = wanted.filter((rule) => !(Array.isArray(present) && present.includes(rule)));
  } else {
    const rules = planned.set
      .filter((s) => s.pointer[0] === 'permission' && s.pointer[1] === 'read')
      .map((s): [string, unknown] => [String(s.pointer[2]), s.value]);
    wanted = rules.filter(([, value]) => value === 'deny').map(([glob]) => glob);
    const read = at(doc, 'permission', 'read');
    missing = read === 'deny' ? [] : wanted.filter((glob) => at(read, glob) !== 'deny');
    edited = missing.some((glob) => at(read, glob) !== undefined) || (read !== undefined && !isDoc(read));
    const agents = await openCodeAgents(root, doc);
    overridden = [...openCodeOverrides(doc, rules), ...agents.allow];
    unread = agents.unread;
  }
  if (!wanted.length)
    return {
      id,
      state: 'inactive',
      reason: t('secret_globs está vacío', 'secret_globs is empty'),
      fix: t('Revisa policy.overrides en foker.config.yaml', 'Review policy.overrides in foker.config.yaml'),
    };
  if (missing.length)
    return {
      id,
      state: missing.length === wanted.length ? 'inactive' : 'incomplete',
      reason: t(
        `faltan ${missing.length} de ${wanted.length} reglas de lectura denegada en ${file}`,
        `${missing.length} of ${wanted.length} read deny rules are missing in ${file}`,
      ),
      fix: edited
        ? t(
            `Vuelve a poner "deny" en esas reglas de ${file}, o ejecuta ${sync(host)} --force, que sobrescribe las ediciones a mano`,
            `Set those rules of ${file} back to "deny", or run ${sync(host)} --force, which overwrites hand edits`,
          )
        : sync(host),
    };
  if (overridden.length)
    return {
      id,
      state: 'incomplete',
      reason: t(
        `reglas que pueden anular la denegación: ${overridden.slice(0, 5).join(', ')}`,
        `rules that can cancel the denial: ${overridden.slice(0, 5).join(', ')}`,
      ),
      fix: t('Quita esas reglas o cámbialas a "deny"', 'Remove those rules or set them to "deny"'),
    };
  if (unread.length)
    return {
      id,
      state: 'unknown',
      reason: t(
        `no se puede comprobar si anulan la denegación: ${unread.slice(0, 5).join(', ')}`,
        `cannot check whether these cancel the denial: ${unread.slice(0, 5).join(', ')}`,
      ),
    };
  // The host merges settings Foker does not read, so complete project rules are never reported as active.
  const count = wanted.length;
  return {
    id,
    state: 'unknown',
    reason:
      host === 'claude-code'
        ? t(
            `${count} reglas en ${file}; los ajustes gestionados (que Foker no lee) pueden ignorar las reglas del proyecto`,
            `${count} rules in ${file}; managed settings (not read by Foker) can ignore project rules`,
          )
        : t(
            `${count} reglas en ${file}; la configuración de usuario de OpenCode (que Foker no lee) puede anularlas por agente`,
            `${count} rules in ${file}; the user's OpenCode configuration (not read by Foker) can override them per agent`,
          ),
    fix:
      host === 'claude-code'
        ? t('Revisa /permissions dentro de Claude Code', 'Check /permissions inside Claude Code')
        : t('Revisa tu configuración global de OpenCode', 'Check your global OpenCode configuration'),
  };
}

function policyMechanisms(policy: PolicyInput['policy'] | undefined, hosts: number, t: Say): Mechanism[] {
  const defaults = resolveConfig({ version: 1 }).policy;
  return (['secret_globs', 'protected_paths'] as const).map((id): Mechanism => {
    if (!policy)
      return {
        id,
        state: 'unknown',
        reason: t('foker.config.yaml no es válido', 'foker.config.yaml is not valid'),
        fix: t('Corrige foker.config.yaml', 'Fix foker.config.yaml'),
      };
    if (!hosts)
      return {
        id,
        state: 'inactive',
        reason: t(
          'ningún anfitrión configurado ni detectado: nada lo aplica a las herramientas del agente',
          'no host configured or detected: nothing applies it to the tools of an agent',
        ),
        fix: t('Añade integrations.targets y ejecuta foker sync', 'Add integrations.targets and run foker sync'),
      };
    const removed = defaults[id].filter((glob) => !policy[id].includes(glob));
    if (!removed.length)
      return { id, state: 'active', reason: t(`${policy[id].length} patrones`, `${policy[id].length} patterns`) };
    return {
      id,
      state: policy[id].length ? 'incomplete' : 'inactive',
      reason: t(
        `más estrecho que el valor por defecto, sin: ${removed.join(', ')}`,
        `narrower than the default, without: ${removed.join(', ')}`,
      ),
      fix: t(
        `Quita policy.overrides[].remove_${id} de foker.config.yaml`,
        `Remove policy.overrides[].remove_${id} from foker.config.yaml`,
      ),
    };
  });
}

/**
 * Entries under `path` (itself included) that group or others can read or write. Links are not followed: what is
 * behind one, or cannot be read, is left `unverified`.
 */
async function openEntries(path: string) {
  const open: string[] = [];
  const queue: { entry: string; hidden: boolean }[] = [{ entry: path, hidden: false }];
  let seen = 0;
  let found = false;
  let unverified = false;
  const failed = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unverified = true;
    return undefined;
  };
  while (queue.length && seen < MAX_STATE_ENTRIES) {
    const { entry, hidden } = queue.pop() as { entry: string; hidden: boolean };
    const info = await lstat(entry).catch(failed);
    if (!info) continue;
    found = true;
    seen++;
    if (info.isSymbolicLink()) {
      unverified = true;
      continue;
    }
    // A directory closed to others hides everything below it, but a link in it still leads elsewhere.
    const others = !hidden && (info.mode & 0o077) !== 0;
    if (others) open.push(entry);
    if (info.isDirectory())
      for (const name of (await readdir(entry).catch(failed)) ?? [])
        queue.push({ entry: join(entry, name), hidden: !others });
  }
  return { open, found, unverified: unverified || queue.length > 0 };
}

const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

async function filePermissions(
  root: string,
  trustBaseDir: string | undefined,
  platform: NodeJS.Platform,
  t: Say,
): Promise<Mechanism[]> {
  const trust = new TrustStore(trustBaseDir).path;
  const targets: [string, string, string[]][] = [
    ['state-permissions', '.foker', [join(root, '.foker')]],
    ['approval-permissions', 'trust.json, approval-grants.json', [trust, join(dirname(trust), 'approval-grants.json')]],
  ];
  const result: Mechanism[] = [];
  for (const [id, label, paths] of targets) {
    if (platform === 'win32') {
      result.push({
        id,
        state: 'unknown',
        reason: t(`${label}: permisos no comprobados en Windows`, `${label}: permissions not checked on Windows`),
      });
      continue;
    }
    const checks = await Promise.all(paths.map(openEntries));
    const open = checks.flatMap((c) => c.open);
    const found = paths.filter((_, i) => checks[i]?.found);
    if (open.length)
      result.push({
        id,
        state: 'incomplete',
        reason: t(
          `${label}: ${open.length} entradas accesibles para otros usuarios`,
          `${label}: ${open.length} entries accessible to other users`,
        ),
        fix: `chmod -R go-rwx ${found.map((p) => quote(p.startsWith(`${root}/`) ? relative(root, p) : p)).join(' ')}`,
      });
    else if (checks.some((c) => c.unverified))
      result.push({
        id,
        state: 'unknown',
        reason: t(
          `${label}: hay enlaces, entradas ilegibles o demasiadas entradas; permisos sin comprobar`,
          `${label}: links, unreadable or too many entries; permissions not verified`,
        ),
      });
    else
      result.push({
        id,
        state: 'active',
        reason: found.length
          ? t(`${label}: sin acceso para otros usuarios`, `${label}: no access for other users`)
          : t(`${label}: aún no existe`, `${label}: does not exist yet`),
      });
  }
  return result;
}

export async function secretProtection(
  root: string,
  env: NodeJS.ProcessEnv,
  input: PolicyInput | undefined,
  options: { language: MessageLanguage; trustBaseDir?: string | undefined; platform?: NodeJS.Platform },
): Promise<SecretProtection> {
  const t: Say = (es, en) => (options.language === 'en' ? en : es);
  const detected = detectHosts((path) => existsSync(join(root, path)));
  const ids = [...new Set([...(input?.targets ?? []), ...detected])].sort() as HostId[];
  const hosts: HostProtection[] = [];
  for (const host of ids) {
    if (!input) {
      // The hook still runs, with the default rules only.
      const policy = resolveConfig({ version: 1 }).policy;
      const hook = await toolHook(root, host, { targets: [host], policy }, env, t);
      hosts.push({
        host,
        mechanisms: [
          hook.state === 'inactive'
            ? hook
            : {
                id: hook.id,
                state: 'incomplete',
                reason: t(
                  'foker.config.yaml no es válido: el hook aplica solo las reglas por defecto, no las del proyecto',
                  'foker.config.yaml is not valid: the hook applies the default rules only, not those of the project',
                ),
                fix: t('Corrige foker.config.yaml', 'Fix foker.config.yaml'),
              },
        ],
      });
      continue;
    }
    const mechanisms = [await toolHook(root, host, input, env, t)];
    const rules = await readRules(root, host, input.policy, t);
    if (rules) mechanisms.push(rules);
    hosts.push({ host, mechanisms });
  }
  return {
    notice: t(
      'Estos mecanismos son un filtro heurístico de lo que el agente pide ejecutar o leer; no son aislamiento.',
      'These mechanisms are a heuristic filter on what the agent asks to run or read; they are not isolation.',
    ),
    hosts,
    other_hosts: t(
      'Anfitriones sin adaptador de hooks (Devin, Gemini CLI, Cursor…): solo se aplica la redacción de las salidas de `foker exec` y de las respuestas MCP de Foker; no se bloquea la lectura de archivos de secretos.',
      'Hosts without a hook adapter (Devin, Gemini CLI, Cursor…): only the redaction of `foker exec` output and of Foker MCP responses applies; reading secret files is not blocked.',
    ),
    fail_open: t(
      'Un hook que no puede ejecutarse (sin Node o binario, tiempo agotado) deja pasar la llamada.',
      'A hook that cannot run (no Node or binary, timeout) lets the call through.',
    ),
    mechanisms: [
      ...policyMechanisms(input?.policy, hosts.length, t),
      ...(await filePermissions(root, options.trustBaseDir, options.platform ?? process.platform, t)),
      {
        id: 'redaction',
        state: 'active',
        reason: t(
          'integrada en los logs de `foker exec` y en las respuestas MCP; no hay ajuste que la desactive; solo reconoce patrones conocidos',
          'built into `foker exec` logs and MCP responses; no setting turns it off; it only knows known patterns',
        ),
      },
    ],
  };
}

const LABELS: Record<ProtectionState, Record<MessageLanguage, string>> = {
  active: { es: 'ACTIVO', en: 'ACTIVE' },
  inactive: { es: 'INACTIVO', en: 'INACTIVE' },
  incomplete: { es: 'INCOMPLETO', en: 'INCOMPLETE' },
  unknown: { es: 'DESCONOCIDO', en: 'UNKNOWN' },
};

export function renderProtection(report: SecretProtection, language: MessageLanguage): string {
  const en = language === 'en';
  const line = (m: Mechanism) =>
    `  ${LABELS[m.state][language]} ${m.id}: ${m.reason}${m.fix && m.state !== 'active' ? ` — ${m.fix}` : ''}`;
  return [
    en ? 'Secret protection (heuristic filter)' : 'Protección de secretos (filtro heurístico)',
    report.notice,
    ...(report.hosts.length
      ? report.hosts.flatMap((h) => [`${h.host}:`, ...h.mechanisms.map(line)])
      : [en ? 'No host configured in this project.' : 'Ningún anfitrión configurado en este proyecto.']),
    report.other_hosts,
    report.fail_open,
    ...report.mechanisms.map(line),
    '',
  ].join('\n');
}
