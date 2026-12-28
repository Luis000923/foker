import { existsSync } from 'node:fs';
import { readFile, rm, rmdir, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { main, parseChoice, runSync } from '@foker/cli';
import {
  trustStatus as classifyTrust,
  compactMode,
  hasRunChecks,
  loadConfig,
  personalLanguage,
  refreshSkills,
  resolveAuthz,
  type TrustStatus as TrustClass,
  trustPreflight,
  trustPreflightText,
  trustState,
  writeFileAtomic,
} from '@foker/engine';
import { externalText, type HostId, type Launcher, OPENCODE_PLUGIN_PATH } from '@foker/integrations';
import { parseDocument } from 'yaml';
import { cachedSession, managedFilesPresent, openMigration, sessionKey } from './fast.js';
import { type HostReport, reportHosts, selectTargets } from './hosts.js';
import { nestedStart } from './nested.js';
import {
  ensureSessionHook,
  hasSessionHook,
  mentionsInstaller,
  removeSessionHook,
  SESSION_HOOKS,
} from './session-hooks.js';
import {
  acquireLock,
  fileHash,
  HOOKS_REVISION,
  type InstallState,
  readState,
  STATE_FILE,
  writeState,
} from './state.js';

export const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

export type Language = 'es' | 'en';

export interface Options {
  root: string;
  env: NodeJS.ProcessEnv;
  /** Directory the command was run from, when it may differ from the root. */
  cwd?: string;
  hosts?: HostId[];
  language?: Language;
  dryRun?: boolean;
  /** Interactive prompt; absent in non-interactive runs (CI, hooks, no TTY). */
  prompt?: (message: string) => Promise<string>;
  trustBaseDir?: string;
  /** `external`: the project gets no npm files and starts Foker through `foker/run.mjs` (ADR-066). */
  launcher?: Launcher;
}

export interface TrustStatus {
  /** `none`: no validation commands to trust; `enforced`: ADR-050 signed authorization registry. */
  state: 'trusted' | 'pending' | 'none';
  /** Shared trust classification (same value as `foker doctor --json`, Autofoker continuity and MCP status). */
  trust_status: TrustClass;
  mode: string;
  action?: string;
}

const LANGUAGE_UNSET =
  'framework language not set: run "npx foker language es" or "npx foker language en" (yours; with --project, for everybody)';

export interface Report {
  root: string;
  version: string;
  launcher: Launcher;
  hosts: HostReport;
  targets: HostId[];
  target_source: string;
  language: Language | null;
  trust: TrustStatus;
  actions: string[];
  writes: string[];
  conflicts: { path: string; reason: string }[];
  recovered: boolean;
  warnings: string[];
}

/** Runs one Foker CLI command in-process and returns its JSON envelope. The same engine as `npx foker`. */
async function cli(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; data: Record<string, unknown> }> {
  let out = '';
  let err = '';
  const code = await main([...argv, '--json', '--non-interactive'], env, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    isTTY: false,
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(out || err) as Record<string, unknown>;
  } catch {
    parsed = { raw: (out || err).trim() };
  }
  if (code !== 0) {
    const errors = (parsed['errors'] as { message?: string }[] | undefined) ?? [];
    throw new Error(`foker ${argv[0]} failed: ${errors.map((e) => e.message).join('; ') || err.trim() || out.trim()}`);
  }
  return { code, data: (parsed['data'] as Record<string, unknown>) ?? parsed };
}

async function configTargets(root: string): Promise<{ targets: HostId[]; language?: Language; launcher?: Launcher }> {
  try {
    const { config } = await loadConfig(root);
    return {
      targets: (config.integrations.targets ?? []) as HostId[],
      ...(config.integrations.language ? { language: config.integrations.language as Language } : {}),
      ...(config.integrations.launcher ? { launcher: config.integrations.launcher } : {}),
    };
  } catch {
    return { targets: [] };
  }
}

/** Adds hosts to integrations.targets preserving comments and foreign keys. Returns true if it changed. */
async function addTargets(root: string, hosts: HostId[], dryRun: boolean): Promise<boolean> {
  const path = join(root, 'foker.config.yaml');
  const doc = parseDocument(await readFile(path, 'utf8'));
  if (doc.errors.length) throw new Error(`foker.config.yaml: ${doc.errors[0]?.message}`);
  const current = ((doc.getIn(['integrations', 'targets']) as { toJSON?: () => unknown })?.toJSON?.() ??
    []) as string[];
  const next = [...new Set([...current, ...hosts])].sort();
  if (next.length === current.length) return false;
  doc.setIn(['integrations', 'targets'], next);
  if (!dryRun) await writeFileAtomic(root, 'foker.config.yaml', doc.toString());
  return true;
}

async function setLauncher(root: string, launcher: Launcher, dryRun: boolean): Promise<void> {
  const doc = parseDocument(await readFile(join(root, 'foker.config.yaml'), 'utf8'));
  if (doc.errors.length) throw new Error(`foker.config.yaml: ${doc.errors[0]?.message}`);
  if (launcher === 'external') doc.setIn(['integrations', 'launcher'], launcher);
  else doc.deleteIn(['integrations', 'launcher']);
  if (!dryRun) await writeFileAtomic(root, 'foker.config.yaml', doc.toString());
}

export async function trustStatus(root: string, trustBaseDir?: string): Promise<TrustStatus> {
  try {
    const loaded = await loadConfig(root);
    const mode = await resolveAuthz(root, trustBaseDir ? { baseDir: trustBaseDir } : {});
    const hasChecks = hasRunChecks(loaded.config.validation);
    if (!hasChecks) return { state: 'none', trust_status: 'not_applicable', mode: mode.mode };
    const trust = await trustState(root, loaded.commandsHash, trustBaseDir ? { trustBaseDir } : {}).catch(() => null);
    const trust_status = classifyTrust(trust, hasChecks);
    if (trust?.trusted) return { state: 'trusted', trust_status, mode: mode.mode };
    const why =
      trust_status === 'revoked'
        ? 'the identity that granted trust was revoked; '
        : trust_status === 'invalid_signature'
          ? 'the trust signature is not valid; '
          : trust_status === 'commands_changed'
            ? 'the validation commands or configuration changed; '
            : trust_status === 'invalid'
              ? 'trust could not be determined (invalid record or configuration); '
              : trust?.reason === 'binding_missing'
                ? 'trust predates the binding to the effective commands (package scripts, package manager, config); '
                : trust?.reason === 'binding_unverifiable'
                  ? `an input of the authorized commands cannot be read (${(trust.unverifiable ?? []).slice(0, 4).join(', ') || 'see foker trust'}): fix the permissions first; `
                  : trust?.reason === 'binding_changed'
                    ? `the definition of the authorized commands changed (${[...(trust.binding?.changed ?? []), ...(trust.binding?.added ?? []), ...(trust.binding?.removed ?? [])].slice(0, 4).join(', ') || 'see foker trust'}); `
                    : '';
    return {
      state: 'pending',
      trust_status,
      mode: mode.mode,
      action:
        why +
        (mode.mode === 'enforced'
          ? 'signed trust.grant required: foker auth challenge trust.grant --identity <id>, then foker trust --authorization <file> --signature <file>'
          : 'the developer runs "npx foker trust" in their own terminal; it lists the validation commands it authorizes for this repository'),
    };
  } catch (error) {
    return {
      state: 'pending',
      trust_status: 'invalid',
      mode: 'unknown',
      action: `config not readable: ${(error as Error).message}`,
    };
  }
}

/** Environment variables that mark an agent or automation session; trust is never offered inside one. */
const AGENT_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'FOKER_HOST_SESSION', 'CI'] as const;

/** True only for a person at a real terminal: stdin and stdout are TTYs and no agent or CI marker is set. */
export function isHumanTerminal(env: NodeJS.ProcessEnv, tty: { stdin: boolean; stdout: boolean }): boolean {
  return tty.stdin && tty.stdout && !AGENT_ENV.some((k) => Boolean(env[k]));
}

export interface TrustOffer {
  /** `granted`/`declined`/`failed`: the existing interactive flow ran. `instruction`: it was not offered. */
  outcome: 'granted' | 'declined' | 'failed' | 'instruction';
  message: string;
}

/**
 * Offers the existing interactive `foker trust` flow to a person at a terminal. It reuses the command as is (it
 * lists the commands and asks its own confirmation); it never passes `--yes`, never simulates an answer and never
 * runs without a human terminal. `--yes`, `--ci`, no TTY, an agent session and enforced mode only print the
 * instruction. Trust stays a human act (ADR-050/051).
 */
export async function offerTrust(
  options: Options & {
    tty: { stdin: boolean; stdout: boolean };
    /** Disables the offer (`--yes`, `--ci`, `--non-interactive`, `--json`, `--dry-run`). */
    suppress?: boolean;
    /** Runs the interactive trust command; defaults to the in-process CLI with a real confirmation. */
    runTrust?: (confirm: (message: string) => Promise<boolean>) => Promise<number>;
  },
): Promise<TrustOffer> {
  const status = await trustStatus(options.root, options.trustBaseDir);
  if (status.state !== 'pending') return { outcome: 'instruction', message: '' };
  // The person reads a security question: in the framework language (configured or chosen at install).
  const language =
    options.language ?? (await configTargets(options.root).catch(() => ({ language: undefined }))).language;
  const es = language === 'es';
  const action = status.action ? ` (${status.action})` : '';
  const pending = es
    ? `confianza pendiente: ejecuta "npx foker trust" en tu propia terminal${action}`
    : `trust pending: run "npx foker trust" in your own terminal${action}`;
  const { launcher } = await configTargets(options.root);
  const instruction = launcher === 'external' ? externalText(pending) : pending;
  const human = isHumanTerminal(options.env, options.tty);
  if (
    options.suppress ||
    !human ||
    !options.prompt ||
    status.mode !== 'legacy' ||
    status.trust_status === 'binding_unverifiable'
  )
    return { outcome: 'instruction', message: instruction };
  const prompt = options.prompt;
  const answer = (
    await prompt(
      es
        ? 'La validación de Foker aún no es de confianza. ¿Revisar y confiar en sus comandos ahora? [s/N] '
        : 'Foker validation is not trusted yet. Review and trust its commands now? [y/N] ',
    )
  ).trim();
  if (!/^(y|yes|s|si|sí)$/i.test(answer)) return { outcome: 'declined', message: instruction };
  const confirm = async (message: string) => /^(y|yes|s|si|sí)$/i.test((await prompt(message)).trim());
  const run =
    options.runTrust ??
    ((confirmFn) =>
      main(['trust', '--cwd', options.root], options.env, {
        stdout: (t) => process.stdout.write(t),
        stderr: (t) => process.stderr.write(t),
        isTTY: true,
        confirm: confirmFn,
        ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      }));
  const code = await run(confirm);
  return code === 0
    ? { outcome: 'granted', message: es ? 'confianza concedida por la persona' : 'trust granted by the person' }
    : { outcome: 'failed', message: instruction };
}

export const LANGUAGE_QUESTION =
  'Select your preferred language\nSelecciona tu idioma preferido\n\n1. Español\n2. English\n> ';

async function askLanguage(prompt: Options['prompt']): Promise<Language | undefined> {
  if (!prompt) return undefined;
  for (let i = 0; i < 3; i++) {
    const choice = parseChoice(await prompt(LANGUAGE_QUESTION));
    if (choice) return choice as Language;
  }
  return undefined;
}

/**
 * Brings a project to the desired state with the existing engine: `foker init` when there is no config, then
 * an incremental `foker sync` only if its check finds differences. Never grants trust, never forces over
 * hand-edited managed content, never touches files it does not manage. Safe to rerun at any time.
 */
export async function setup(options: Options & { keepTargets?: boolean }): Promise<Report> {
  const { root, env } = options;
  const dryRun = Boolean(options.dryRun);
  const release = dryRun ? async () => {} : await acquireLock(root);
  try {
    const previous = await readState(root);
    const recovered = previous?.stage === 'started';
    const actions: string[] = [];
    const warnings: string[] = [];
    const writes = new Set<string>();
    const saved = await configTargets(root);
    const hosts = reportHosts(root, env, saved.targets);
    // A session repairs what the configuration says; only a person adds a host to it.
    const { targets, source } =
      options.keepTargets && existsSync(join(root, 'foker.config.yaml'))
        ? { targets: saved.targets, source: 'detected' as const }
        : selectTargets(hosts, options.hosts);
    const state: InstallState = {
      schema: 1,
      version: VERSION,
      stage: 'started',
      targets,
      created: previous?.created ?? {},
      new_files: previous?.new_files ?? [],
      hooks: previous?.hooks ?? {},
      updated_at: new Date().toISOString(),
      ...(previous?.config_hash ? { config_hash: previous.config_hash } : {}),
    };
    if (!dryRun) await writeState(root, state);

    let language: Language | undefined =
      options.language ?? saved.language ?? (env['FOKER_LANGUAGE'] as Language | undefined);
    if (language && !['es', 'en'].includes(language)) throw new Error(`unsupported language: ${language} (es, en)`);
    // First interactive point without a saved preference; never asked again once stored.
    if (!language) language = await askLanguage(options.prompt);

    const external = (options.launcher ?? saved.launcher) === 'external';
    let conflicts: Report['conflicts'] = [];
    const newFiles = new Set(state.new_files);
    const noteNew = (paths: string[]) => {
      for (const p of paths) if (!existsSync(join(root, p))) newFiles.add(p);
    };
    if (!existsSync(join(root, 'foker.config.yaml'))) {
      const initArgs = [
        'init',
        '--cwd',
        root,
        '--targets',
        targets.join(','),
        '--skip-spec',
        '--skip-attribution',
        '--skip-git-hooks',
        ...(language ? ['--language', language] : []),
        ...(external ? ['--launcher', 'external'] : []),
      ];
      const preview = (await cli([...initArgs, '--dry-run'], env)).data;
      noteNew([...((preview['files'] as string[]) ?? []), ...((preview['synced'] as string[]) ?? [])]);
      const { data } = await cli([...initArgs, ...(dryRun ? ['--dry-run'] : [])], env);
      actions.push(`init (${targets.join(', ')})`);
      for (const f of [...((data['files'] as string[]) ?? []), ...((data['synced'] as string[]) ?? [])]) writes.add(f);
      if (!dryRun)
        for (const f of ['foker.config.yaml', 'foker/rules.md', 'foker/.htaccess']) {
          const hash = fileHash(join(root, f));
          if (hash && (data['files'] as string[] | undefined)?.includes(f)) state.created[f] = hash;
        }
    } else {
      if (language && language !== saved.language) {
        await cli(['language', language, '--project', '--cwd', root, ...(dryRun ? ['--dry-run'] : [])], env);
        actions.push(`language ${language}`);
        writes.add('foker.config.yaml');
      }
      if (options.launcher && options.launcher !== (saved.launcher ?? 'project')) {
        await setLauncher(root, options.launcher, dryRun);
        actions.push(`launcher ${options.launcher}`);
        writes.add('foker.config.yaml');
      }
      if (await addTargets(root, targets, dryRun)) {
        actions.push(`targets += ${targets.filter((t) => !saved.targets.includes(t)).join(', ')}`);
        writes.add('foker.config.yaml');
      }
      // Copies in foker/skills/ hide the included skills: refresh the ones nobody edited, keep the rest.
      const refreshed = await refreshSkills(root, { dryRun });
      if (refreshed.length) {
        actions.push(`skills updated: ${refreshed.join(', ')}`);
        for (const name of refreshed) writes.add(`foker/skills/${name}/`);
      }
      // Incremental sync: plan first; write only when the plan differs (no change = zero writes).
      const check = await runSync(root, { check: true });
      conflicts = check.plan.conflicts.map((c) => ({ path: c.path, reason: c.reason }));
      if (check.plan.writes.length && !conflicts.length) {
        noteNew(check.plan.writes.filter((w) => w.content !== null).map((w) => w.path));
        const applied = await runSync(root, { dryRun });
        for (const w of applied.plan.writes) writes.add(w.path);
        actions.push('sync');
      }
      if (conflicts.length)
        warnings.push(
          'some managed files were edited by hand; they were kept. Review them, then run "npx foker sync --force" to regenerate',
        );
    }
    // Every host the project is configured for, not only the one named now: an update reaches all of them.
    const wanted = new Set([...saved.targets, ...targets]);
    for (const hook of SESSION_HOOKS.filter((h) => wanted.has(h.host))) {
      noteNew([hook.file]);
      let changed = false;
      try {
        changed = await ensureSessionHook(root, hook, dryRun, external);
      } catch (error) {
        // A file of a host nobody named now does not stop the session of the one that was.
        if (targets.includes(hook.host)) throw error;
        warnings.push((error as Error).message);
      }
      if (!changed) continue;
      writes.add(hook.file);
      actions.push(`${hook.host} SessionStart hook`);
      state.hooks[hook.file] = hook.host;
      // Said once, next to the change; `status` repeats it on request.
      if (hook.approval) warnings.push(hook.approval);
    }
    // Our entry of a host the person removed from the configuration would bring it back to work: it goes.
    for (const hook of SESSION_HOOKS.filter((h) => !wanted.has(h.host))) {
      if (!(await hasSessionHook(root, hook))) continue;
      writes.add(hook.file);
      actions.push(`${hook.host} SessionStart hook removed`);
      delete state.hooks[hook.file];
      if (dryRun) continue;
      await removeSessionHook(root, hook);
    }
    // In a dry run nothing is installed yet, so the missing link says nothing.
    if (
      !external &&
      !dryRun &&
      !existsSync(join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'foker.cmd' : 'foker'))
    )
      warnings.push(
        'the "foker" command is not linked in node_modules/.bin (pnpm, Yarn and Bun link only direct dependencies): add @foker/cli as a devDependency so hooks and MCP can start it',
      );
    const finalLanguage = language ?? (await configTargets(root)).language;
    if (!finalLanguage) warnings.push(LANGUAGE_UNSET);

    // Only next to a real change: a repeated run reports nothing.
    if (actions.length && targets.includes('claude-code') && !existsSync(join(root, 'foker/config/models.yaml')))
      actions.push('models: agents inherit the session model; a person can run "npx foker models use anthropic"');

    const trust = await trustStatus(root, options.trustBaseDir);
    if (!dryRun) {
      state.new_files = [...newFiles].sort();
      state.stage = 'complete';
      state.hooks_revision = HOOKS_REVISION;
      const hash = fileHash(join(root, 'foker.config.yaml'));
      if (hash) state.config_hash = hash;
      state.updated_at = new Date().toISOString();
      await writeState(root, state);
    }
    const said = external ? externalText : (text: string) => text;
    if (trust.action) trust.action = said(trust.action);
    return {
      root,
      version: VERSION,
      launcher: external ? 'external' : 'project',
      hosts,
      targets,
      target_source: source,
      language: finalLanguage ?? null,
      trust,
      actions: actions.map(said),
      writes: [...writes].sort(),
      conflicts,
      recovered,
      warnings: warnings.map(said),
    };
  } finally {
    await release();
  }
}

/**
 * SessionStart entry point. Fast path: same installer version and same config hash as the last complete run
 * means nothing changed, so it reads two small files and writes nothing. Otherwise it runs `setup`
 * non-interactively. Returns a short context block for the agent (well under 500 tokens).
 */
export async function session(options: Options): Promise<{ context: string; ran: boolean }> {
  const cached = cachedSession(options.root, options.env, VERSION);
  if (cached) return { context: cached, ran: false };
  let warnings: string[] = [];
  const state = await readState(options.root);
  const current = fileHash(join(options.root, 'foker.config.yaml'));
  let ran = false;
  if (
    !(
      state?.stage === 'complete' &&
      state.version === VERSION &&
      current &&
      current === state.config_hash &&
      state.hooks_revision === HOOKS_REVISION &&
      managedFilesPresent(options.root)
    )
  ) {
    const { prompt: _ignored, ...rest } = options;
    warnings = (await setup({ ...rest, keepTargets: true })).warnings;
    ran = true;
  }
  // Key taken before reading config and trust: if either changes while the context is built, the keys differ and
  // nothing is cached.
  const keyBefore = sessionKey(options.root, options.env, VERSION);
  const { language: shared, launcher } = await configTargets(options.root);
  const own = await personalLanguage(options.root);
  const language = own ?? shared;
  const trust = await trustStatus(options.root, options.trustBaseDir);
  // AGENTS.md already says how to work with Foker: here goes only what changes from one session to another.
  const lines = [`Foker ${VERSION} is set up in this project.`];
  if (language)
    lines.push(
      `Talk to the developer in ${language === 'es' ? 'Spanish' : 'English'} (${own && shared && own !== shared ? 'their own choice, above the language of the project' : 'framework language'}).`,
    );
  else
    lines.push(
      'Framework language is not set: answer in the language that the user writes, without asking. `npx foker language es|en` keeps their choice, and changes no file of the project.',
    );
  if ((await compactMode(options.root)) !== 'off')
    lines.push('Long logs only (install, build, CI): `set -o pipefail; COMMAND 2>&1 | npx foker compact`.');
  const unit = openMigration(options.root);
  if (unit)
    lines.push(
      unit.id
        ? `A migration is open here. Go on with \`npx foker autofoker ${unit.held ? 'brief' : 'claim'} ${unit.id} --compact\`, whose answer is the procedure: load a skill or an MCP tool of Foker for it only if that answer names it. \`npx foker migrate --status --compact\` shows how it is.`
        : 'A migration is open here. `npx foker migrate --status --compact` gives the next command, and the answers of those commands the procedure: load a skill or an MCP tool of Foker for it only if one of them names it.',
    );
  if (trust.state === 'pending') {
    // Read-only preflight: names the renewal cause and the exact command. Never grants; silent when trusted.
    const pre = await trustPreflight(options.root, options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {});
    lines.push(
      pre.human_required
        ? `${trustPreflightText(pre, 'en')} Do not grant it yourself.`
        : `Workspace trust is pending, so Foker will not run this repository's validation commands. Do not grant it yourself: ${trust.action}.`,
    );
  }
  // Approval notes are for the person (setup, status, doctor): the agent cannot act on them.
  const forAgent = warnings.filter((w) => !SESSION_HOOKS.some((h) => h.approval === w) && w !== LANGUAGE_UNSET);
  for (const w of forAgent) lines.push(`Note: ${w}.`);
  const text = `${lines.join('\n')}\n`;
  const context = launcher === 'external' ? externalText(text) : text;
  // Cache the block for the zero-write fast path; written only when something changed since the last session.
  const key = sessionKey(options.root, options.env, VERSION);
  const latest = await readState(options.root);
  if (key && key === keyBefore && latest?.stage === 'complete') {
    const release = await acquireLock(options.root);
    try {
      const fresh = await readState(options.root);
      if (fresh) await writeState(options.root, { ...fresh, session: { key, context } });
    } finally {
      await release();
    }
  }
  return { context, ran };
}

/** How each configured host starts a Foker session, and what a person still has to approve. */
export async function sessionHooks(root: string, targets: HostId[]) {
  const result: { host: HostId; file: string; installed: boolean; approval?: string }[] = [];
  for (const hook of SESSION_HOOKS.filter((h) => targets.includes(h.host)))
    result.push({
      host: hook.host,
      file: hook.file,
      installed: await hasSessionHook(root, hook),
      ...(hook.approval ? { approval: hook.approval } : {}),
    });
  if (targets.includes('opencode'))
    result.push({
      host: 'opencode',
      file: OPENCODE_PLUGIN_PATH,
      installed: existsSync(join(root, OPENCODE_PLUGIN_PATH)),
    });
  return result;
}

export async function status(options: Options) {
  const saved = await configTargets(options.root);
  const state = await readState(options.root);
  const configured = existsSync(join(options.root, 'foker.config.yaml'));
  let pending: string[] = [];
  let conflicts: { path: string; reason: string }[] = [];
  if (configured) {
    try {
      const check = await runSync(options.root, { check: true });
      pending = check.plan.writes.map((w) => w.path);
      conflicts = check.plan.conflicts.map((c) => ({ path: c.path, reason: c.reason }));
    } catch (error) {
      conflicts = [{ path: 'foker.config.yaml', reason: (error as Error).message }];
    }
  }
  return {
    root: options.root,
    version: VERSION,
    configured,
    launcher: saved.launcher ?? 'project',
    state: state ?? null,
    interrupted: state?.stage === 'started',
    hosts: reportHosts(options.root, options.env, saved.targets),
    language: saved.language ?? null,
    trust: await trustStatus(options.root, options.trustBaseDir),
    sync_pending: pending,
    conflicts,
    session_hooks: await sessionHooks(options.root, saved.targets),
    ...(options.cwd ? { nested: nestedStart(options.root, options.cwd) } : {}),
  };
}

/**
 * Removes only what Foker manages: host integrations (through `foker sync` with no targets, which deletes
 * managed blocks and keys whose hash still matches the manifest), the SessionStart hook it added and its own
 * state. With `purge`, also the config and rules files it created, if still byte-identical. Application code,
 * hand-edited managed content and user files are never touched.
 */
/** Removes directories left empty by an uninstall, walking up from each removed path, never above root. */
async function pruneEmptyDirs(root: string, paths: string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = parts.length - 1; i > 0; i--) dirs.add(parts.slice(0, i).join('/'));
  }
  // Deepest first, so a parent is tried after its children.
  for (const dir of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    try {
      await rmdir(join(root, dir));
    } catch {
      // Not empty or already gone: it holds user files, leave it.
    }
  }
}

/** Exact content Foker leaves in a file it created once its own block or key is gone. */
const RESIDUE: Record<string, string> = {
  'CLAUDE.md': '@AGENTS.md',
  'AGENTS.md': '',
  ...Object.fromEntries(SESSION_HOOKS.map((h) => [h.file, '{}'])),
};

export async function uninstall(options: Options & { purge?: boolean }) {
  const { root } = options;
  const dryRun = Boolean(options.dryRun);
  const release = dryRun ? async () => {} : await acquireLock(root);
  const removed: string[] = [];
  const kept: { path: string; reason: string }[] = [];
  try {
    // Read under the lock: a setup or uninstall that finished while this one waited is taken into account.
    const state = await readState(root);
    // Only an installation made by this installer is undone here; a project set up by hand keeps its integrations.
    if (!state)
      throw new Error(
        'no foker-install state in this project: nothing was installed by it. To remove integrations by hand use "npx foker sync --target <hosts>"',
      );
    if (existsSync(join(root, 'foker.config.yaml'))) {
      const { config } = await loadConfig(root);
      const plan = await runSync(root, {
        config: { ...config, integrations: { ...config.integrations, targets: [] } },
        dryRun,
      });
      for (const c of plan.plan.conflicts) kept.push({ path: c.path, reason: c.reason });
      if (plan.applied || dryRun) for (const w of plan.plan.writes) removed.push(w.path);
    }
    if (dryRun) {
      removed.push(...SESSION_HOOKS.filter((h) => state.hooks[h.file]).map((h) => h.file));
      if (options.purge)
        for (const [file, hash] of Object.entries(state.created))
          if (fileHash(join(root, file)) === hash) removed.push(file);
      return { root, removed: [...new Set(removed)].sort(), kept, dryRun };
    }
    for (const hook of SESSION_HOOKS) {
      try {
        if (await removeSessionHook(root, hook)) removed.push(hook.file);
      } catch {
        // Not JSON (comments, a hand edit): the file is left as it is and the uninstall goes on.
        if (!kept.some((k) => k.path === hook.file) && (await mentionsInstaller(root, hook)))
          kept.push({ path: hook.file, reason: 'not valid JSON: remove the foker-install hook by hand' });
      }
    }
    for (const file of state.new_files ?? []) {
      const path = join(root, file);
      if (!(file in RESIDUE) || !existsSync(path)) continue;
      if ((await readFile(path, 'utf8')).trim() === RESIDUE[file]) {
        await unlink(path);
        removed.push(file);
      }
    }
    if (options.purge) {
      for (const [file, hash] of Object.entries(state.created)) {
        if (fileHash(join(root, file)) === hash) {
          await unlink(join(root, file));
          removed.push(file);
        } else if (existsSync(join(root, file))) kept.push({ path: file, reason: 'modified after install' });
      }
      if (!existsSync(join(root, 'foker.config.yaml')))
        await rm(join(root, 'foker', 'sync-manifest.json'), { force: true });
    }
    // State goes last and only on success, while the lock is still held: a failed uninstall can be retried.
    await rm(join(root, STATE_FILE), { force: true });
    removed.push(STATE_FILE);
  } finally {
    await release();
  }
  await pruneEmptyDirs(root, removed);
  return { root, removed: [...new Set(removed.filter((p) => p !== STATE_FILE))].sort(), kept };
}
