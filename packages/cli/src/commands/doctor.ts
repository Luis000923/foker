import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { estimateTokens, versionInfo } from '@foker/core';
import {
  displayLocator,
  FOKER_GITIGNORE_RULES,
  FokerError,
  hasRunChecks,
  loadConfig,
  matchGlobs,
  trustState,
  trustStatus,
  windowsExecutable,
} from '@foker/engine';
import { type HostId, hostBinaries, MANIFEST_PATH } from '@foker/integrations';
import { externalPath, hostSpawn } from '../host-spawn.js';
import { type Command, flag } from '../types.js';
import { renderProtection, secretProtection } from './secret-protection.js';
import { runSync } from './sync.js';
import { applyUiLanguage } from './ui-language.js';

const exec = promisify(execFile);

/** Evalúa reglas en orden cuando Git no puede consultar el repositorio. */
/** The oldest Git that the tests of the engine pass with. Older ones ignore GIT_CONFIG_GLOBAL, which isolates a copy. */
const OLDEST_GIT = [2, 32] as const;
export function gitVersionStatus(output: string): { status: 'ok' | 'warn'; message: string; hint?: string } {
  const message = output.trim();
  const [major, minor] = (/(\d+)\.(\d+)/.exec(message) ?? []).slice(1).map(Number);
  if (major === undefined || minor === undefined) return { status: 'warn', message, hint: 'Unknown version of Git' };
  const old = major < OLDEST_GIT[0] || (major === OLDEST_GIT[0] && minor < OLDEST_GIT[1]);
  return old
    ? {
        status: 'warn',
        message,
        hint: `Install Git ${OLDEST_GIT.join('.')} or later: tasks can stay blocked with this one`,
      }
    : { status: 'ok', message };
}

export function fallbackIgnored(text: string): boolean {
  let ignored = false;
  for (const line of text.split(/\r?\n/)) {
    const rule = line.trim();
    if (!rule || rule.startsWith('#')) continue;
    const negate = rule.startsWith('!');
    const pattern = (negate ? rule.slice(1) : rule).replace(/^\//, '').replace(/\/$/, '');
    if (matchGlobs('.foker', [pattern]) || matchGlobs('.foker/x', [pattern])) ignored = !negate;
  }
  return ignored;
}

/** Resultado de una comprobación de `foker doctor`. */
export interface Check {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  message: string;
  hint?: string;
  /** Shared trust classification; only on the `trust` check. */
  trust_status?: string;
  /** Only on the `trust` check: effective-command locators that changed since trust was granted. */
  renewal_needed_for?: string[];
  /** Only on the `trust` check: exact command the person runs (doctor never grants). */
  fix?: string;
  human_required?: boolean;
}

type Probe = (command: string, args: string[]) => Promise<void>;

/**
 * Sonda por código de salida. En Windows los CLI instalados con npm son shims `.cmd`:
 * `execFile` no aplica PATHEXT y Node rechaza `.cmd` sin shell, así que se resuelven
 * y se lanzan con el cmd.exe del sistema como en `runCheck` (FPC-005, ADR-022). Un
 * binario cuyo destino real está en el proyecto no se ejecuta; el PATH del hijo excluye
 * el proyecto. En POSIX se conserva la invocación directa por nombre.
 */
export function hostProbe(
  root: string,
  env: NodeJS.ProcessEnv,
  {
    platform = process.platform,
    resolveWindows = windowsExecutable,
    run = exec,
    real = realpath,
  }: {
    platform?: NodeJS.Platform;
    resolveWindows?: typeof windowsExecutable;
    run?: typeof exec;
    real?: (path: string) => Promise<string>;
  } = {},
): Probe {
  return async (command, args) => {
    let spawnable = { executable: command, args, cwd: root, env, windowsVerbatimArguments: false };
    if (platform === 'win32') {
      const realRoot = await real(root);
      const path = await externalPath(env, realRoot, platform, real);
      // Se resuelve con el PATH ya filtrado: una entrada del proyecto no puede aportar el host.
      const resolved = await resolveWindows(command, realRoot, { ...env, PATH: path.join(';') });
      if (!resolved) throw new Error(`${command} no está en PATH`);
      spawnable = hostSpawn(await real(resolved), args, realRoot, env, path, platform);
    }
    await run(spawnable.executable, spawnable.args, {
      cwd: spawnable.cwd,
      env: spawnable.env,
      timeout: 5000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: spawnable.windowsVerbatimArguments,
    });
  };
}

/** Consulta únicamente el código de salida: nunca incorpora la salida de autenticación. */
export async function checkHost(
  target: HostId,
  root: string,
  env: NodeJS.ProcessEnv,
  probe: Probe = hostProbe(root, env),
): Promise<Check[]> {
  const command = hostBinaries[target];
  const id = `host:${target}`;
  try {
    await probe(command, ['--version']);
  } catch {
    return [{ id, status: 'warn', message: `${command} no disponible`, hint: `Instala ${command} y abre una sesión` }];
  }
  const checks: Check[] = [{ id, status: 'ok', message: `${command} disponible` }];
  const args = target === 'codex' ? ['login', 'status'] : target === 'claude-code' ? ['auth', 'status'] : undefined;
  if (!args) {
    checks.push({
      id: `${id}:session`,
      status: 'warn',
      message: 'Sesión PENDIENTE de verificación manual',
      hint: `Comprueba la sesión en ${command}`,
    });
    return checks;
  }
  try {
    await probe(command, args);
    checks.push({ id: `${id}:session`, status: 'ok', message: 'Sesión disponible' });
  } catch {
    checks.push({
      id: `${id}:session`,
      status: 'warn',
      message: 'No se pudo confirmar la sesión',
      hint: `Inicia sesión en ${command}; si el comando no existe, verifica manualmente`,
    });
  }
  return checks;
}

/** Límite de tokens de `foker/rules.md` (FOKER-SPEC §9.8). */
const RULES_MAX_TOKENS = 1500;

function versionAtLeast(version: string, minimum: [number, number]): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, '').split('.').map(Number);
  return major > minimum[0] || (major === minimum[0] && minor >= minimum[1]);
}

/** Servidores MCP del proyecto distintos de `foker` (T5). */
function otherMcpServers(root: string): string[] {
  const found = new Set<string>();
  const read = (path: string, pick: (doc: Record<string, unknown>) => unknown) => {
    try {
      const doc = JSON.parse(readFileSync(join(root, path), 'utf8')) as Record<string, unknown>;
      const servers = pick(doc);
      if (servers && typeof servers === 'object') {
        for (const name of Object.keys(servers)) if (name !== 'foker') found.add(`${path}: ${name}`);
      }
    } catch {
      // Ausente o no JSON: lo informa sync.
    }
  };
  read('.mcp.json', (d) => d['mcpServers']);
  read('opencode.json', (d) => d['mcp']);
  read('.agents/mcp_config.json', (d) => d['mcpServers']);
  return [...found].sort();
}

/** Heurística de sandbox de SO (C4): contenedor o sandbox declarado por el anfitrión. */
function sandboxDetected(env: NodeJS.ProcessEnv): boolean {
  return (
    existsSync('/.dockerenv') ||
    existsSync('/run/.containerenv') ||
    Boolean(env['FOKER_SANDBOX'] || env['CLAUDE_CODE_SANDBOX'] || env['SANDBOX_RUNTIME'])
  );
}

export async function runDoctor(
  root: string,
  env: NodeJS.ProcessEnv,
  options: { fix?: boolean; dryRun?: boolean; configPath?: string; trustBaseDir?: string },
) {
  const checks: Check[] = [];
  const add = (check: Check) => checks.push(check);

  add(
    versionAtLeast(process.versions.node, [22, 14])
      ? { id: 'node', status: 'ok', message: `Node.js ${process.versions.node}` }
      : { id: 'node', status: 'fail', message: `Node.js ${process.versions.node} < 22.14`, hint: 'Actualiza Node.js' },
  );
  try {
    const info = versionInfo();
    add({ id: 'addon', status: 'ok', message: `Addon nativo ${info.coreVersion} (API ${info.nativeApi})` });
  } catch (error) {
    const code = error instanceof FokerError ? error.code : 'FKR-INT-003';
    add({ id: 'addon', status: 'fail', message: `${code}: addon nativo no disponible`, hint: 'Reinstala foker' });
  }
  try {
    const { stdout } = await exec('git', ['--version'], { timeout: 5000 });
    add({ id: 'git', ...gitVersionStatus(stdout) });
  } catch {
    add({
      id: 'git',
      status: 'warn',
      message: 'git no encontrado',
      hint: 'Sin git, los gates usan instantáneas de hashes',
    });
  }

  let loaded: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    loaded = await loadConfig(root, options);
    add({
      id: 'config',
      status: loaded.source ? 'ok' : 'warn',
      message: loaded.source
        ? `${options.configPath ?? 'foker.config.yaml'} válido`
        : 'Sin foker.config.yaml: se usan los valores por defecto',
      ...(loaded.source ? {} : { hint: 'Ejecuta foker init' }),
    });
    for (const override of loaded.overrides ?? []) {
      add({
        id: 'policy-override',
        status: 'warn',
        message: `Política relajada: ${JSON.stringify(override)}`,
        hint: 'Revisa policy.overrides',
      });
    }
  } catch (error) {
    add({
      id: 'config',
      status: 'fail',
      message: error instanceof Error ? error.message : String(error),
      hint: `Corrige ${options.configPath ?? 'foker.config.yaml'} (FKR-CFG-001)`,
    });
  }

  if (loaded) {
    for (const target of loaded.config.integrations.targets ?? []) {
      for (const check of await checkHost(target, root, env)) add(check);
    }
    const trust = await trustState(root, loaded.commandsHash, {
      ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
    }).catch(() => null);
    const status = trustStatus(trust, hasRunChecks(loaded.config.validation));
    const moved = [
      ...(trust?.binding?.changed ?? []),
      ...(trust?.binding?.added ?? []),
      ...(trust?.binding?.removed ?? []),
    ];
    // The person reads this in the framework language (`foker language`); identifiers and commands stay literal.
    const en = (await applyUiLanguage(root)) === 'en';
    const t = (es: string, english: string) => (en ? english : es);
    const warn = (message: string, hint: string): Check => ({
      id: 'trust',
      status: 'warn',
      message: `${t('Workspace no confiado', 'Workspace not trusted')} (FKR-POL-010): ${message}`,
      hint,
      trust_status: status,
      renewal_needed_for: moved,
      fix: trust?.mode === 'enforced' ? 'foker auth challenge trust.grant --identity <id>' : 'foker trust',
      human_required: true,
    });
    const renew = t('Revisa los comandos y renueva con foker trust', 'Review the commands and renew with foker trust');
    const signed = t('Renueva con una autorización firmada', 'Renew with a signed authorization');
    add(
      status === 'trusted'
        ? {
            id: 'trust',
            status: 'ok',
            message: t('Workspace confiado', 'Workspace trusted'),
            trust_status: status,
            human_required: false,
          }
        : status === 'not_applicable'
          ? {
              id: 'trust',
              status: 'ok',
              message: t('Sin checks que confiar', 'No checks to trust'),
              trust_status: status,
            }
          : status === 'binding_missing'
            ? warn(
                t(
                  'la confianza es anterior a la vinculación con los comandos efectivos',
                  'the trust predates the binding to the effective commands',
                ),
                t(
                  'Revisa los comandos y renueva con foker trust (no se migra de forma automática)',
                  'Review the commands and renew with foker trust (it is not migrated automatically)',
                ),
              )
            : status === 'binding_unverifiable'
              ? warn(
                  `${t('no se pudo leer', 'could not read')} ${(trust?.unverifiable ?? []).slice(0, 4).join(', ') || t('una entrada de los comandos', 'a command entry')}`,
                  t(
                    'Corrige los permisos o el error de lectura y vuelve a ejecutar foker doctor',
                    'Fix the permissions or the read error and run foker doctor again',
                  ),
                )
              : status === 'binding_changed'
                ? warn(
                    `${t('cambió la definición de los comandos autorizados', 'the definition of the trusted commands changed')}${moved.length ? ` (${moved.slice(0, 6).map(displayLocator).join(', ')})` : ''}`,
                    t('Revisa los cambios y renueva con foker trust', 'Review the changes and renew with foker trust'),
                  )
                : status === 'revoked'
                  ? warn(
                      t(
                        'la identidad que concedió la confianza fue revocada',
                        'the identity that granted trust was revoked',
                      ),
                      signed,
                    )
                  : status === 'invalid_signature'
                    ? warn(t('la firma de la confianza no es válida', 'the trust signature is not valid'), signed)
                    : status === 'commands_changed'
                      ? warn(
                          t(
                            'cambiaron los comandos o la configuración de validación',
                            'the commands or the validation configuration changed',
                          ),
                          renew,
                        )
                      : status === 'invalid'
                        ? warn(
                            t(
                              'no se pudo determinar la confianza (registro o configuración no válidos)',
                              'trust could not be determined (invalid record or configuration)',
                            ),
                            renew,
                          )
                        : warn(
                            t(
                              'no hay confianza concedida (o se revocó)',
                              'no trust has been granted (or it was revoked)',
                            ),
                            t('Revisa los comandos y ejecuta foker trust', 'Review the commands and run foker trust'),
                          ),
    );
    try {
      const { plan } = await runSync(root, { check: true, config: loaded.config });
      const drift = plan.writes.length + plan.conflicts.length;
      const synced = existsSync(join(root, MANIFEST_PATH));
      add(
        !synced && plan.writes.length > 0
          ? { id: 'sync', status: 'warn', message: 'Integraciones sin generar', hint: 'Ejecuta foker sync' }
          : drift === 0
            ? { id: 'sync', status: 'ok', message: 'Integraciones al día' }
            : {
                id: 'sync',
                status: 'warn',
                message: `Deriva de sync: ${drift} archivo(s)`,
                hint: plan.conflicts.length ? 'Hay ediciones manuales (FKR-SYN-001)' : 'Ejecuta foker sync',
              },
      );
    } catch (error) {
      add({ id: 'sync', status: 'warn', message: error instanceof Error ? error.message : String(error) });
    }
  }

  try {
    const rules = await readFile(join(root, 'foker/rules.md'), 'utf8');
    const tokens = estimateTokens(rules);
    add(
      tokens <= RULES_MAX_TOKENS
        ? { id: 'rules', status: 'ok', message: `foker/rules.md: ${tokens} tokens` }
        : {
            id: 'rules',
            status: 'warn',
            message: `foker/rules.md: ${tokens} tokens > ${RULES_MAX_TOKENS}`,
            hint: 'Resume las reglas',
          },
    );
  } catch {
    add({ id: 'rules', status: 'warn', message: 'Sin foker/rules.md', hint: 'Ejecuta foker init' });
  }

  const others = otherMcpServers(root);
  add(
    others.length
      ? {
          id: 'mcp',
          status: 'warn',
          message: `Otros servidores MCP en el proyecto: ${others.join(', ')}`,
          hint: 'Revisa que sean de confianza (T5)',
        }
      : { id: 'mcp', status: 'ok', message: 'Sin otros servidores MCP en el proyecto' },
  );
  add(
    sandboxDetected(env)
      ? { id: 'sandbox', status: 'ok', message: 'Sandbox de SO detectado' }
      : {
          id: 'sandbox',
          status: 'warn',
          message: 'No se detecta sandbox de SO (C4)',
          hint: 'Ejecuta el agente en un sandbox o contenedor (REQ-SEC-001)',
        },
  );

  const gitignorePath = join(root, '.gitignore');
  const gitignore = await readFile(gitignorePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  let ignored = fallbackIgnored(gitignore);
  try {
    await exec('git', ['check-ignore', '-q', '.foker/x'], { cwd: root, timeout: 5000 });
    ignored = true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) ignored = false;
  }
  const proposed: string[] = [];
  const fixed: string[] = [];
  if (options.fix) {
    // Solo acciones seguras (FOKER-SPEC §16.1).
    if (!existsSync(join(root, '.foker'))) {
      proposed.push('.foker/');
      if (!options.dryRun) {
        await mkdir(join(root, '.foker'), { recursive: true });
        fixed.push('.foker/');
      }
    }
    if (!ignored) {
      proposed.push('.gitignore');
      if (!options.dryRun) {
        await appendFile(
          gitignorePath,
          `${gitignore && !gitignore.endsWith('\n') ? '\n' : ''}${FOKER_GITIGNORE_RULES.join('\n')}\n`,
        );
        fixed.push('.gitignore');
      }
    }
  }
  add(
    ignored || fixed.includes('.gitignore')
      ? { id: 'gitignore', status: 'ok', message: '.foker/ está en .gitignore' }
      : { id: 'gitignore', status: 'warn', message: '.foker/ no está en .gitignore', hint: 'foker doctor --fix' },
  );
  // Only when an Autofoker run exists: how many decisions wait for a person and how much work still continues.
  if (existsSync(join(root, '.foker/autofoker/state.json'))) {
    try {
      const { autonomyStatus } = await import('@foker/autofoker');
      const status = await autonomyStatus(root, options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {});
      add(
        status.pending.length
          ? {
              id: 'autonomy',
              status: 'warn',
              message: `${status.pending.length} decisión(es) humana(s) pendiente(s); ${status.if_wait.continue} tarea(s) independiente(s) continúan`,
              hint: 'foker autonomy pending',
            }
          : { id: 'autonomy', status: 'ok', message: 'Sin decisiones humanas pendientes' },
      );
    } catch (error) {
      add({
        id: 'autonomy',
        status: 'warn',
        message: error instanceof Error ? error.message.slice(0, 200) : String(error),
      });
    }
  }
  const language = await applyUiLanguage(root);
  const protection = await secretProtection(
    root,
    env,
    loaded
      ? {
          targets: loaded.config.integrations.targets ?? [],
          policy: { ...loaded.policy, launcher: loaded.config.integrations.launcher },
        }
      : undefined,
    { language, trustBaseDir: options.trustBaseDir },
  );
  const open = [...protection.hosts.flatMap((h) => h.mechanisms), ...protection.mechanisms].filter(
    (m) => m.state !== 'active',
  ).length;
  add({
    id: 'secret-protection',
    status: open ? 'warn' : 'ok',
    message:
      language === 'en'
        ? `${open} secret mechanism(s) not confirmed active (heuristic filter, not isolation)`
        : `${open} mecanismo(s) de secretos sin confirmar como activos (filtro heurístico, no aislamiento)`,
    ...(open ? { hint: language === 'en' ? 'See the detail below' : 'Ver el detalle abajo' } : {}),
  });
  return { checks, fixed, proposed, secret_protection: protection, language };
}

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'Diagnóstico: Node, addon, git, configuración, trust, sync, reglas, otros MCP y sandbox',
  maxArgs: 0,
  flags: [flag('fix', 'boolean', 'Aplica solo correcciones seguras (crear .foker/, añadirlo a .gitignore)')],
  async run(ctx) {
    const { checks, fixed, proposed, secret_protection, language } = await runDoctor(ctx.cwd, ctx.env, {
      fix: Boolean(ctx.flags['fix']),
      dryRun: Boolean(ctx.flags['dry-run']),
      ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
      ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
    });
    const icon = { ok: '✓', warn: '!', fail: '✗' } as const;
    const human = `${checks
      .map((c) => `${icon[c.status]} ${c.id}: ${c.message}${c.hint ? ` — ${c.hint}` : ''}`)
      .join(
        '\n',
      )}\n${ctx.flags['dry-run'] && proposed.length ? `Se modificarían: ${proposed.join(', ')}\n` : ''}\n${renderProtection(secret_protection, language)}`;
    return {
      data: {
        checks,
        fixed,
        proposed,
        secret_protection,
        trust_status: checks.find((c) => c.id === 'trust')?.trust_status ?? null,
      },
      // What is right needs no line. A control that is not proven to be active does, with its limits.
      compact: {
        passed: checks.filter((c) => c.status === 'ok').length,
        problems: checks.filter((c) => c.status !== 'ok' && c.id !== 'secret-protection'),
        fixed,
        proposed,
        secret_protection: {
          notice: secret_protection.notice,
          unproven_missing: [
            ...secret_protection.hosts.flatMap((h) => h.mechanisms.map((m) => ({ ...m, id: `${h.host}:${m.id}` }))),
            ...secret_protection.mechanisms,
          ].filter((m) => m.state !== 'active'),
          fail_open_warning: secret_protection.fail_open,
        },
      },
      whole: true,
      warnings: [],
      human,
      exitCode: checks.some((c) => c.status === 'fail') ? 1 : 0,
    };
  },
};
