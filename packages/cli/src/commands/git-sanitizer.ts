import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  DEFAULT_SANITIZER_AGENTS,
  FokerError,
  findAgentMentions,
  type HookChange,
  hooksStatus,
  installHooks,
  loadConfig,
  resolveHookBinary,
  resolveSanitizerSettings,
  SANITIZER_HOOKS,
  type SanitizerHook,
  type SanitizerSettings,
  sanitizeCommitMessage,
  uninstallHooks,
  writeFileAtomic,
} from '@foker/engine';
import { type FokerConfig, formatIssues, validate } from '@foker/schemas';
import { parseDocument } from 'yaml';
import { readHandleBounded } from '../fs-bounded.js';
import { type Command, flag, type Message, type Result } from '../types.js';
import { userFile } from '../user-file.js';

const ACTIONS = ['install', 'uninstall', 'status', 'test', 'config', 'hook'] as const;
const RULES = ['remove_agent_mentions', 'remove_empty_lines', 'normalize_whitespace'] as const;
const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Ejemplos del encargo (antes → después). `test` sin argumentos los comprueba como autodiagnóstico. */
export const SANITIZER_EXAMPLES: { name: string; input: string; expected: string }[] = [
  {
    name: 'menciones en el cuerpo',
    input:
      'feat(auth): add JWT authentication\n\n@claude @codex\nImplemented authentication middleware and token validation.\n',
    expected: 'feat(auth): add JWT authentication\n\nImplemented authentication middleware and token validation.\n',
  },
  {
    name: 'líneas independientes e issue',
    input:
      'feat(api): implement user endpoints\n\n@claude\n@codex\n\nAdded CRUD endpoints for user management.\nCloses #42\n',
    expected: 'feat(api): implement user endpoints\n\nAdded CRUD endpoints for user management.\nCloses #42\n',
  },
  {
    name: 'mención al final',
    input: 'fix(database): resolve connection timeout\n\nImplemented connection pooling.\n@devin\n',
    expected: 'fix(database): resolve connection timeout\n\nImplemented connection pooling.\n',
  },
  {
    name: 'contenido legítimo intacto',
    input:
      'docs: contact dev@claude.ai\n\nSee https://example.com/@codex and `@devin`.\nUses @foker/core.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n',
    expected:
      'docs: contact dev@claude.ai\n\nSee https://example.com/@codex and `@devin`.\nUses @foker/core.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n',
  },
];

const ok = (data: unknown, human: string, warnings: Message[] = [], exitCode = 0): Result => ({
  data,
  human,
  warnings,
  exitCode,
});

async function settingsFor(root: string): Promise<{ settings: SanitizerSettings; source: string | null }> {
  const loaded = await loadConfig(root);
  return { settings: resolveSanitizerSettings(loaded.config.commit_sanitizer), source: loaded.source };
}

/** Reescribe el archivo de mensaje sin dejarlo a medias: temporal en el mismo directorio y rename. */
async function replaceMessage(path: string, content: string): Promise<void> {
  const temporary = `${path}.foker-${randomBytes(4).toString('hex')}.tmp`;
  try {
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(temporary, content, { mode });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Ejecución desde Git. Nunca rompe un commit por un fallo propio: ante cualquier error deja el mensaje
 * tal cual, informa por stderr y sale con 0. Solo `commit-msg` con menciones restantes sale con 1.
 */
async function runHook(ctx: Parameters<Command['run']>[0]): Promise<Result> {
  const [hook, file] = [ctx.args[1], ctx.args[2]];
  if (!SANITIZER_HOOKS.includes(hook as SanitizerHook) || !file)
    throw new FokerError('FKR-INP-001', `Uso: foker git-sanitizer hook <${SANITIZER_HOOKS.join('|')}> <archivo>`);
  const say = (text: string) => ctx.display(`foker git-sanitizer: ${text}\n`);
  try {
    const { settings } = await settingsFor(ctx.cwd);
    if (!settings.enabled) return ok({ hook, enabled: false, changed: false }, '');
    const path = resolve(ctx.cwd, file);
    // Size check and read share one descriptor, so the message cannot change between them.
    const handle = await open(path, 'r');
    let size: number;
    let buffer: Buffer;
    try {
      size = (await handle.stat()).size;
      if (size > MAX_MESSAGE_BYTES) {
        say(`mensaje de ${size} bytes: se deja sin limpiar`);
        return ok({ hook, changed: false, skipped: 'size' }, '');
      }
      const bounded = await readHandleBounded(handle, MAX_MESSAGE_BYTES);
      if (!bounded) {
        say(`mensaje de más de ${MAX_MESSAGE_BYTES} bytes: se deja sin limpiar`);
        return ok({ hook, changed: false, skipped: 'size' }, '');
      }
      buffer = bounded;
    } finally {
      await handle.close();
    }
    const text = buffer.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buffer)) {
      say('el mensaje no es UTF-8 (i18n.commitEncoding): se deja sin limpiar');
      return ok({ hook, changed: false, skipped: 'encoding' }, '');
    }
    const result = sanitizeCommitMessage(text, settings);
    if (result.changed) {
      await replaceMessage(path, result.message);
      say(
        `${result.removed.length} mención(es) interna(s) eliminada(s): ${result.removed.map((m) => m.text).join(', ')}`,
      );
    }
    if (hook === 'commit-msg') {
      const left = findAgentMentions(result.message, settings.agents);
      if (left.length && settings.cleanup.remove_agent_mentions)
        return {
          data: { hook, changed: result.changed, remaining: left },
          human: '',
          warnings: [],
          errors: [
            {
              code: 'FKR-POL-001',
              message: `Quedan menciones internas en el mensaje: ${left.map((m) => `${m.line}:${m.column} ${m.text}`).join(', ')}`,
              hint: 'Edita el mensaje o usa FOKER_SANITIZER_SKIP=1 para omitir la limpieza una vez.',
            },
          ],
          exitCode: 1,
        };
    }
    return ok({ hook, changed: result.changed, removed: result.removed }, '');
  } catch (error) {
    say(`no se pudo limpiar el mensaje (${error instanceof Error ? error.message : String(error)}); se deja intacto`);
    return ok({ hook, changed: false, error: error instanceof Error ? error.message : String(error) }, '');
  }
}

function renderChanges(title: string, changes: HookChange[], dir: string): string {
  return [
    `${title} (${dir})`,
    ...changes.map(
      (c) => `- ${c.hook}: ${c.action}${c.manager ? ` [${c.manager}]` : ''}${c.reason ? ` — ${c.reason}` : ''}`,
    ),
    '',
  ].join('\n');
}

async function editConfig(ctx: Parameters<Command['run']>[0]): Promise<Result> {
  const list = (name: string) =>
    String(ctx.flags[name] ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  const add = list('add-agent');
  const remove = list('remove-agent');
  const rules = list('rule');
  const enable = Boolean(ctx.flags['enable']);
  const disable = Boolean(ctx.flags['disable']);
  if (enable && disable) throw new FokerError('FKR-INP-001', '--enable y --disable son excluyentes');
  const editing = add.length || remove.length || rules.length || enable || disable;
  const { settings, source } = await settingsFor(ctx.cwd);
  if (!editing) {
    const human = [
      `Git Commit Sanitizer: ${settings.enabled ? 'activado' : 'desactivado'} (${source ?? 'valores por defecto'})`,
      `Agentes: ${settings.agents.map((a) => `@${a}`).join(' ')}`,
      ...Object.entries(settings.cleanup).map(([k, v]) => `- ${k}: ${v}`),
      '',
    ].join('\n');
    return ok({ ...settings, source }, human);
  }
  const path = join(ctx.cwd, 'foker.config.yaml');
  const text = await readFile(path, 'utf8').catch(() => {
    throw new FokerError(
      'FKR-INP-001',
      'No hay foker.config.yaml: ejecuta foker init antes de cambiar la configuración',
    );
  });
  const document = parseDocument(text);
  const agents = new Set(settings.agents);
  for (const a of add) agents.add(a.replace(/^@/, '').toLowerCase());
  for (const a of remove) agents.delete(a.replace(/^@/, '').toLowerCase());
  if (add.length || remove.length) document.setIn(['commit_sanitizer', 'agents'], [...agents]);
  if (enable || disable) document.setIn(['commit_sanitizer', 'enabled'], enable);
  for (const rule of rules) {
    const match = /^([a-z_]+)=(true|false)$/.exec(rule);
    if (!match || !(RULES as readonly string[]).includes(match[1] as string))
      throw new FokerError('FKR-INP-001', `Regla inválida: ${rule} (usa ${RULES.join('|')}=true|false)`);
    document.setIn(['commit_sanitizer', 'cleanup', match[1] as string], match[2] === 'true');
  }
  const result = validate<FokerConfig>('foker-config', document.toJS());
  if (!result.ok) throw new FokerError('FKR-CFG-001', formatIssues(result.issues));
  const next = resolveSanitizerSettings(result.value.commit_sanitizer);
  if (!ctx.flags['dry-run']) await writeFileAtomic(ctx.cwd, 'foker.config.yaml', document.toString());
  return ok(
    { ...next, source: path, written: !ctx.flags['dry-run'] },
    `${ctx.flags['dry-run'] ? 'Se escribiría' : 'Actualizado'} foker.config.yaml: ${next.enabled ? 'activado' : 'desactivado'}; agentes ${next.agents.map((a) => `@${a}`).join(' ')}\n`,
  );
}

async function runTest(ctx: Parameters<Command['run']>[0]): Promise<Result> {
  const { settings } = await settingsFor(ctx.cwd);
  const input =
    ctx.args[1] ?? (ctx.flags['path'] ? await readFile(await userFile(ctx, String(ctx.flags['path'])), 'utf8') : null);
  if (input !== null) {
    const result = sanitizeCommitMessage(input, settings);
    const human = result.changed
      ? `${result.removed.length} mención(es): ${result.removed.map((m) => `${m.line}:${m.column} ${m.text}`).join(', ')}\n\n--- antes\n${input.trimEnd()}\n\n+++ después\n${result.message.trimEnd()}\n`
      : 'Sin menciones internas: el mensaje queda igual.\n';
    return ok({ input, output: result.message, changed: result.changed, removed: result.removed }, human);
  }
  const limit = ctx.flags['limit'] ? Number(ctx.flags['limit']) : 0;
  if (limit) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new FokerError('FKR-INP-001', '--limit debe ser un entero entre 1 y 1000');
    // Solo lectura: informa qué commits recientes tendrían menciones. Nunca reescribe historial.
    const { execFile } = await import('node:child_process');
    const log = await new Promise<string>((done, fail) =>
      execFile(
        'git',
        ['log', `-n${limit}`, '--format=%H%x00%B%x1e'],
        { cwd: ctx.cwd, maxBuffer: 16 << 20 },
        (e, out) => (e ? fail(new FokerError('FKR-INP-001', `git log falló: ${e.message}`)) : done(out)),
      ),
    );
    const commits = log
      .split('\x1e')
      .map((entry) => entry.replace(/^\n/, ''))
      .filter(Boolean)
      .map((entry) => {
        const [sha, body = ''] = entry.split('\0');
        return { sha: (sha ?? '').slice(0, 12), mentions: findAgentMentions(body, settings.agents) };
      })
      .filter((c) => c.mentions.length);
    return ok(
      { checked: limit, commits },
      commits.length
        ? `${commits.length} commit(s) con menciones (el historial no se reescribe):\n${commits.map((c) => `- ${c.sha}: ${c.mentions.map((m) => m.text).join(', ')}`).join('\n')}\n`
        : `Ningún commit de los últimos ${limit} tiene menciones internas.\n`,
    );
  }
  const results = SANITIZER_EXAMPLES.map((example) => {
    const output = sanitizeCommitMessage(example.input, resolveSanitizerSettings(undefined)).message;
    return { name: example.name, ok: output === example.expected, output };
  });
  const failed = results.filter((r) => !r.ok);
  return ok(
    { examples: results },
    `${results.map((r) => `${r.ok ? '✓' : '✗'} ${r.name}`).join('\n')}\n${failed.length ? `${failed.length} ejemplo(s) fallan\n` : 'Limpieza verificada sin crear commits.\n'}`,
    [],
    failed.length ? 1 : 0,
  );
}

export const gitSanitizerCommand: Command = {
  name: 'git-sanitizer',
  description:
    'Git Commit Sanitizer: elimina menciones internas de agentes (@claude, @codex…) de los mensajes de commit mediante hooks',
  maxArgs: 5,
  flags: [
    flag('add-agent', 'string', 'config: añade identidades separadas por comas (sin @)'),
    flag('remove-agent', 'string', 'config: quita identidades separadas por comas'),
    flag('enable', 'boolean', 'config: activa la limpieza'),
    flag('disable', 'boolean', 'config: desactiva la limpieza (los hooks no tocan el mensaje)'),
    flag('rule', 'string', `config: reglas separadas por comas (${RULES.join('|')}=true|false)`),
    flag('path', 'string', 'test: lee el mensaje de un archivo'),
    flag('limit', 'string', 'test: revisa los últimos N commits sin modificarlos'),
  ],
  async run(ctx) {
    const action = ctx.args[0] ?? 'status';
    if (!(ACTIONS as readonly string[]).includes(action))
      throw new FokerError('FKR-INP-001', `Acción desconocida: ${action} (usa ${ACTIONS.join(', ')})`);
    const dryRun = Boolean(ctx.flags['dry-run']);
    if (action === 'hook') return runHook(ctx);
    if (action === 'test') return runTest(ctx);
    if (action === 'config') return editConfig(ctx);
    if (action === 'install' || action === 'uninstall') {
      const result =
        action === 'install' ? await installHooks(ctx.cwd, { dryRun }) : await uninstallHooks(ctx.cwd, { dryRun });
      const warnings: Message[] = result.changes
        .filter((c) => c.action === 'skipped' || (c.reason && c.action !== 'unchanged'))
        .map((c) => ({ code: 'FKR-INP-001', message: `${c.hook}: ${c.reason}` }));
      if (action === 'install') {
        const { settings } = await settingsFor(ctx.cwd);
        if (!settings.enabled)
          warnings.push({
            code: 'FKR-CFG-001',
            message: 'commit_sanitizer.enabled es false: los hooks no limpiarán nada',
            hint: 'foker git-sanitizer config --enable',
          });
        if (!(await resolveHookBinary(ctx.cwd, ctx.env)))
          warnings.push({
            code: 'FKR-INP-001',
            message:
              'El hook no encontrará foker: instala @foker/cli en el proyecto, añádelo al PATH o define FOKER_BIN',
          });
      }
      const title = `${dryRun ? '[dry-run] ' : ''}${action === 'install' ? 'Hooks instalados' : 'Hooks desinstalados'}`;
      return ok({ ...result, dry_run: dryRun }, renderChanges(title, result.changes, result.dir), warnings);
    }
    // status
    const [status, { settings, source }, binary] = await Promise.all([
      hooksStatus(ctx.cwd),
      settingsFor(ctx.cwd),
      resolveHookBinary(ctx.cwd, ctx.env),
    ]);
    const active = settings.enabled && status.hooks.every((h) => h.state === 'installed' || h.state === 'composed');
    const human = [
      `Git Commit Sanitizer: ${active ? 'activo' : 'inactivo'}`,
      `- Configuración: ${settings.enabled ? 'activada' : 'desactivada'} (${source ?? 'por defecto'}); agentes ${settings.agents.map((a) => `@${a}`).join(' ')}`,
      `- Hooks: ${status.dir}${status.manager ? ` [${status.manager}]` : ''}${status.hooksPath ? ` (core.hooksPath=${status.hooksPath})` : ''}`,
      ...status.hooks.map(
        (h) =>
          `  - ${h.hook}: ${h.state}${(h.state === 'installed' || h.state === 'composed') && !h.current ? ' (bloque desactualizado: foker git-sanitizer install)' : ''}${h.reason ? ` — ${h.reason}` : ''}`,
      ),
      `- Ejecutable para el hook: ${binary ?? 'no encontrado'}`,
      '',
    ].join('\n');
    return ok(
      {
        active,
        enabled: settings.enabled,
        agents: settings.agents,
        default_agents: DEFAULT_SANITIZER_AGENTS,
        source,
        binary,
        ...status,
      },
      human,
    );
  },
};
