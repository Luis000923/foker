import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { FokerError } from '@foker/core';
import {
  ABSENT_DIGEST,
  assertBindingVerifiable,
  bindingSources,
  type CommandBinding,
  describeChallenge,
  diffBindingSources,
  grantTrust,
  loadConfig,
  parseChallenge,
  resolveAuthz,
  resolveCommandBinding,
  TrustStore,
} from '@foker/engine';
import { type Command, flag } from '../types.js';

const NOT_COVERED = [
  'dependencias transitivas y el contenido del lockfile',
  'binarios resueltos por PATH y sus versiones',
  'valores de variables de entorno',
  'archivos que leen las pruebas, módulos importados, fixtures y fuentes',
  'red y servicios remotos',
  'configuración del gestor de paquetes fuera del repositorio (usuario o global)',
  'versiones que el lockfile o el registro resuelven para paquetes ejecutados',
];

/** What the person is about to authorize: per check, kind, coverage, inputs (locators only) and notes. */
function describeBinding(binding: CommandBinding): string {
  const lines: string[] = [];
  for (const [name, check] of Object.entries(binding.checks)) {
    lines.push(`  ${name}: tipo ${check.kind}, cobertura ${check.coverage}`);
    for (const input of check.inputs)
      lines.push(`    - ${input.source}${input.digest === ABSENT_DIGEST ? ' (ausente)' : ''}`);
    for (const note of check.notes) lines.push(`    nota: ${note}`);
    if (check.coverage === 'partial')
      lines.push('    cobertura parcial: no se puede garantizar la vigencia de todo lo que ejecuta');
  }
  return lines.length ? `Definición efectiva de los comandos:\n${lines.join('\n')}\n` : '';
}

function describePrevious(
  previous: { binding_sources?: Record<string, string>; binding_digest?: string } | undefined,
  binding: CommandBinding,
): string {
  if (!previous) return '';
  if (!previous.binding_digest || !previous.binding_sources)
    return 'Registro anterior sin vinculación con los comandos efectivos (concedido antes de ADR-056): al confirmar se renueva con la definición de arriba.\n';
  const diff = diffBindingSources(previous.binding_sources, bindingSources(binding));
  const parts = [
    ...diff.changed.map((s) => `  cambiado: ${s}`),
    ...diff.added.map((s) => `  añadido: ${s}`),
    ...diff.removed.map((s) => `  retirado: ${s}`),
  ];
  return parts.length
    ? `Cambios desde la confianza anterior:\n${parts.join('\n')}\n`
    : 'Sin cambios en la definición efectiva desde la confianza anterior.\n';
}

export const trustCommand: Command = {
  name: 'trust',
  description: 'Confía en el workspace',
  flags: [
    flag('yes', 'boolean', 'Solo sin registro de autorización, con --ci y CI=true: confianza de automatización (L0)'),
    flag('authorization', 'string', 'Desafío trust.grant firmado (registro de autorización activo)'),
    flag('signature', 'string', 'Firma SSHSIG del desafío'),
    flag('revoke', 'boolean', 'Retira la confianza de esta raíz (no requiere terminal)'),
  ],
  maxArgs: 0,
  async run(ctx) {
    const configPath = ctx.flags['config'] ? String(ctx.flags['config']) : undefined;
    const base = {
      ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      ...(configPath ? { configPath } : {}),
    };
    if (ctx.flags['revoke']) {
      if (ctx.flags['authorization'] || ctx.flags['signature'] || ctx.flags['yes'])
        throw new FokerError('FKR-INP-001', '--revoke no se combina con --authorization, --signature ni --yes');
      const revoked = await new TrustStore(ctx.trustBaseDir).revoke(ctx.cwd);
      return { data: { revoked, trusted: false }, warnings: [], exitCode: 0 };
    }
    const authPath = ctx.flags['authorization'] ? String(ctx.flags['authorization']) : '';
    const sigPath = ctx.flags['signature'] ? String(ctx.flags['signature']) : '';
    if (authPath || sigPath) {
      if (!authPath || !sigPath) throw new FokerError('FKR-INP-001', '--authorization y --signature van juntos');
      const challenge = parseChallenge(await readFile(resolve(ctx.cwd, authPath), 'utf8'));
      if (!ctx.nonInteractive) ctx.display(describeChallenge(challenge));
      const signature = await readFile(resolve(ctx.cwd, sigPath), 'utf8');
      const { entry, verified } = await grantTrust(ctx.cwd, { challenge, signature }, base);
      return {
        data: {
          trusted: true,
          commands_hash: entry.commands_hash,
          assurance: 'L2',
          variant: verified.variant,
          identity: verified.identity.id,
        },
        warnings: [],
        exitCode: 0,
      };
    }
    const mode = await resolveAuthz(ctx.cwd, {
      ...(ctx.trustBaseDir ? { baseDir: ctx.trustBaseDir } : {}),
      ...(configPath ? { configPath } : {}),
    });
    if (mode.mode === 'enforced')
      throw new FokerError(
        'FKR-POL-010',
        'Este repositorio tiene registro de autorización: «foker auth challenge trust.grant --identity <id>», firma y «foker trust --authorization <desafío> --signature <firma>».',
      );
    // Legacy: --yes con --ci y CI=true es automatización declarada (L0), nunca una autorización humana.
    if (ctx.flags['yes'] && !(ctx.flags['ci'] && ctx.env['CI'] === 'true'))
      throw new FokerError('FKR-INP-001', '--yes exige --ci y CI=true');
    if (!ctx.flags['yes'] && (ctx.nonInteractive || !ctx.confirm))
      throw new FokerError(
        'FKR-POL-010',
        (await import('@foker/integrations')).textFor(
          ctx.cwd,
          'Trust requiere confirmación por TTY. Sal de la sesión del agente y ejecuta «foker trust» (o «npx foker trust») en un terminal interactivo, en la raíz del proyecto.',
        ),
      );
    const loaded = await loadConfig(ctx.cwd, configPath ? { configPath } : {});
    for (const [name, check] of Object.entries(loaded.config.validation.checks))
      ctx.display(`${name}: ${JSON.stringify(check && 'run' in check ? check.run : check)}\n`);
    const store = new TrustStore(ctx.trustBaseDir);
    for (const [name, measure] of Object.entries(loaded.config.validation.measures ?? {}))
      ctx.display(`measure:${name}: ${JSON.stringify(measure.run)}\n`);
    if (loaded.config.validation.delivery)
      ctx.display(`delivery: ${JSON.stringify(loaded.config.validation.delivery)}\n`);
    const binding = await resolveCommandBinding(ctx.cwd, loaded.config.validation);
    ctx.display(describeBinding(binding));
    assertBindingVerifiable(binding);
    ctx.display(describePrevious(await store.find(ctx.cwd).catch(() => undefined), binding));
    ctx.display(
      `No cubierto por la confianza (sigue siendo responsabilidad de la persona):\n${NOT_COVERED.map((n) => `  - ${n}`).join('\n')}\n`,
    );
    if (!ctx.flags['yes'] && !(await ctx.confirm?.('¿Confiar en estos comandos? [s/N] ')))
      throw new FokerError('FKR-POL-010', 'Confianza no concedida');
    const automation = Boolean(ctx.flags['yes']);
    await store.approve(
      ctx.cwd,
      loaded.commandsHash,
      automation ? `ci:${userInfo().username}` : userInfo().username,
      'cli',
      { digest: binding.digest, sources: bindingSources(binding) },
    );
    return {
      data: {
        trusted: true,
        commands_hash: loaded.commandsHash,
        binding_digest: binding.digest,
        assurance: automation ? 'L0' : 'L1',
      },
      warnings: automation
        ? [
            {
              code: 'FKR-POL-010',
              message: 'Confianza de automatización declarada (L0): no es una autorización humana',
            },
          ]
        : [],
      exitCode: 0,
    };
  },
};
