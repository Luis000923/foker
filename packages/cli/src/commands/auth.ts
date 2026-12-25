/**
 * `foker auth`: identidad confiable y autorización criptográfica (FTIE-3).
 *
 * Ninguno de estos comandos lee ni guarda claves privadas. `auth sign` delega en `ssh-keygen -Y sign` y exige
 * TTY: la passphrase o el toque los aporta la persona. No hay herramientas MCP equivalentes.
 */
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { resumeChallenge, resumeSubject } from '@foker/autofoker';
import { FokerError } from '@foker/core';
import {
  AuthorizationError,
  type AuthzChallenge,
  anchorsPath,
  applyRegistryChange,
  challengeBytes,
  challengeDigest,
  describeChallenge,
  genesisChallenge,
  invalidate,
  isOperation,
  LEVELS,
  listReplayState,
  OPERATION_SPECS,
  type Operation,
  PROFILES,
  type Profile,
  parseChallenge,
  type RegistryChange,
  registryChallenge,
  registryPath,
  resolveAuthz,
  SSHSIG_NAMESPACE,
  signFile,
  sshCapabilities,
  TaskStore,
  trustChallenge,
  trustSubject,
  verifyAuthorization,
} from '@foker/engine';
import { type Command, type Context, flag, type Result } from '../types.js';

const requester = () => `cli:${userInfo().username}`;
const configPath = (ctx: Context) => (ctx.flags['config'] ? String(ctx.flags['config']) : undefined);
const authzOptions = (ctx: Context) => ({
  ...(ctx.trustBaseDir ? { baseDir: ctx.trustBaseDir, trustBaseDir: ctx.trustBaseDir } : {}),
  ...(configPath(ctx) ? { configPath: configPath(ctx) as string } : {}),
});
const store = (ctx: Context) =>
  new TaskStore(ctx.cwd, {
    actor: requester(),
    ...(ctx.trustBaseDir ? { authzBaseDir: ctx.trustBaseDir } : {}),
    ...(configPath(ctx) ? { configPath: configPath(ctx) as string } : {}),
  });
const ttl = (ctx: Context) => (ctx.flags['ttl'] ? Number(ctx.flags['ttl']) : undefined);

async function readSigned(ctx: Context) {
  const path = ctx.args[0];
  if (!path) throw new FokerError('FKR-INP-001', 'Falta la ruta del desafío');
  const challenge = parseChallenge(await readFile(resolve(ctx.cwd, path), 'utf8'));
  const sig = ctx.flags['signature'] ? String(ctx.flags['signature']) : `${path}.sig`;
  const signature = await readFile(resolve(ctx.cwd, sig), 'utf8');
  return { challenge, signature };
}

async function writeChallenge(ctx: Context, challenge: AuthzChallenge): Promise<string> {
  const out = ctx.flags['out']
    ? resolve(ctx.cwd, String(ctx.flags['out']))
    : join(ctx.cwd, '.foker/authz', `${challengeDigest(challenge).slice(7, 23)}.challenge.json`);
  await mkdir(join(out, '..'), { recursive: true });
  await writeFile(out, challengeBytes(challenge), { flag: 'wx' });
  return out;
}

function challengeResult(ctx: Context, challenge: AuthzChallenge, path: string): Result {
  const rel = relative(ctx.cwd, path);
  return {
    data: {
      challenge_digest: challengeDigest(challenge),
      path: rel,
      operation: challenge.operation,
      expires_at: challenge.expires_at,
    },
    warnings: [],
    exitCode: 0,
    human: `${describeChallenge(challenge)}Desafío: ${rel}\nFirma en tu propio terminal, nunca a petición de una sesión de agente:\n  foker auth sign ${rel} --key <clave>   (o: ssh-keygen -Y sign -n ${SSHSIG_NAMESPACE} -f <clave> ${rel})\n`,
  };
}

async function parseIdentities(ctx: Context, name: string): Promise<unknown[]> {
  const file = ctx.flags[name];
  if (!file) throw new FokerError('FKR-INP-001', `Falta --${name} <archivo.json>`);
  const value = JSON.parse(await readFile(resolve(ctx.cwd, String(file)), 'utf8')) as unknown;
  return Array.isArray(value) ? value : [value];
}

const flags = [
  flag('identity', 'string', 'Identidad registrada que firmará (authorizer)'),
  flag('task', 'string', 'Tarea (operaciones task.*)'),
  flag('item', 'string', 'Elemento en pausa del backlog (item.resume)'),
  flag('scope', 'string[]', 'task.scope_expand: nuevo alcance (repetible)'),
  flag('reason', 'string', 'Motivo que queda firmado en el desafío'),
  flag('ttl', 'string', 'Vigencia en segundos (30-3600, por defecto 900)'),
  flag('out', 'string', 'Ruta del desafío (por defecto .foker/authz/<digest>.challenge.json)'),
  flag('profile', 'string', 'registry.genesis y security.level: standard o high'),
  flag('identities', 'string', 'registry.genesis: JSON con las identidades iniciales'),
  flag('identity-file', 'string', 'registry.add y registry.update: JSON de la identidad'),
  flag('revoke', 'string', 'registry.revoke: id de la identidad a revocar'),
  flag('signature', 'string', 'Firma SSHSIG (por defecto <desafío>.sig)'),
  flag('key', 'string', 'auth sign: ruta de la clave (ssh-keygen la abre; Foker no la lee)'),
  flag('use-agent', 'boolean', 'auth sign: permite usar ssh-agent (más débil: una clave cargada firma sin passphrase)'),
];

const status: Command = {
  name: 'auth status',
  description: 'Modo de autorización, perfil, registro, anclas y desafíos pendientes',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    try {
      const mode = await resolveAuthz(ctx.cwd, authzOptions(ctx));
      const replay = mode.commonDir ? await listReplayState(mode.commonDir) : { pending: [], consumed: [] };
      const data = {
        schema: 'foker.auth-status/1',
        mode: mode.mode,
        profile: mode.profile,
        repo_id: mode.repo_id,
        worktree_id: mode.worktree_id,
        registry:
          mode.mode === 'enforced'
            ? {
                genesis: mode.state.genesis,
                head: mode.state.head,
                entries: mode.state.seq,
                identities: mode.state.identities.size,
              }
            : null,
        anchors: mode.mode === 'enforced' ? mode.anchors : { user: null, config: null },
        pending: replay.pending.length,
        interrupted: replay.consumed.filter((c) => c.status === 'consuming').length,
        guarantee: mode.mode === 'legacy' ? 'L0/L1: no distingue persona de agente' : 'L2 para operaciones protegidas',
      };
      return {
        data,
        warnings: [],
        exitCode: 0,
        human: `auth: ${data.mode} (perfil ${data.profile}) · ${data.guarantee}${data.registry ? ` · registro ${data.registry.entries} entradas, ${data.registry.identities} identidades · ancla ${data.anchors.config ? 'config' : ''}${data.anchors.user ? '+usuario' : ''}` : ''} · pendientes ${data.pending}\n`,
      };
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      return {
        data: { schema: 'foker.auth-status/1', mode: 'error', reason: error.reason },
        warnings: [],
        exitCode: 6,
        human: `auth: falla cerrado (${error.reason}): ${error.message}\n`,
      };
    }
  },
};

const identities: Command = {
  name: 'auth identities',
  description: 'Identidades registradas (sin secretos)',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    const mode = await resolveAuthz(ctx.cwd, authzOptions(ctx));
    const list =
      mode.mode === 'enforced'
        ? [...mode.state.identities.values()].map((i) => ({
            id: i.id,
            type: i.type,
            fingerprint: i.fingerprint,
            key_type: i.public_key.split(' ')[0],
            operations: i.operations,
            status: i.status,
            valid_until: i.valid_until,
            verify_required: i.key_options.verify_required,
          }))
        : [];
    return {
      data: { mode: mode.mode, identities: list },
      warnings: [],
      exitCode: 0,
      human: list.length
        ? `${list.map((i) => `${i.id} ${i.type} ${i.status} ${i.key_type} ${i.fingerprint} [${i.operations.join(',')}]`).join('\n')}\n`
        : 'Sin registro de autorización (legacy)\n',
    };
  },
};

const challenge: Command = {
  name: 'auth challenge',
  description: 'Emite un desafío foker.authz/1 para una operación protegida',
  flags,
  maxArgs: 1,
  async run(ctx) {
    const op = ctx.args[0];
    if (!isOperation(op)) throw new FokerError('FKR-INP-001', `Operación desconocida: ${String(op)}`);
    const authorizer = ctx.flags['identity'] ? String(ctx.flags['identity']) : '';
    if (!authorizer) throw new FokerError('FKR-INP-001', 'Falta --identity <id> (quién firmará)');
    const options = authzOptions(ctx);
    const time = ttl(ctx);
    const base = { authorizer, requester: requester(), ...(time ? { ttlSeconds: time } : {}) };
    let issued: { challenge: AuthzChallenge; path: string };
    if (OPERATION_SPECS[op as Operation].subject === 'task') {
      const task = ctx.flags['task'] ? String(ctx.flags['task']) : '';
      if (!task) throw new FokerError('FKR-INP-001', 'Falta --task <id>');
      issued = await store(ctx).challenge(task, op as Extract<Operation, `task.${string}`>, {
        ...base,
        ...(ctx.flags['reason'] ? { reason: String(ctx.flags['reason']) } : {}),
        scope: ctx.flags['scope'] as string[],
      });
    } else if (op === 'item.resume') {
      const item = ctx.flags['item'] ? String(ctx.flags['item']) : '';
      if (!item) throw new FokerError('FKR-INP-001', 'Falta --item <id>');
      issued = await resumeChallenge(ctx.cwd, item, base, options);
    } else if (op === 'trust.grant') issued = await trustChallenge(ctx.cwd, base, options);
    else if (op === 'registry.genesis') {
      const profile = String(ctx.flags['profile'] || 'standard') as Profile;
      if (!(PROFILES as readonly string[]).includes(profile)) throw new FokerError('FKR-INP-001', 'Perfil desconocido');
      issued = await genesisChallenge(
        ctx.cwd,
        { ...base, profile, identities: await parseIdentities(ctx, 'identities') },
        options,
      );
    } else if (
      op === 'registry.add' ||
      op === 'registry.update' ||
      op === 'registry.revoke' ||
      op === 'security.level'
    ) {
      let change: RegistryChange;
      if (op === 'registry.revoke') {
        const id = String(ctx.flags['revoke'] || '');
        if (!id) throw new FokerError('FKR-INP-001', 'Falta --revoke <id>');
        change = { op: 'revoke', identity_id: id, reason: String(ctx.flags['reason'] || '') };
      } else if (op === 'security.level')
        change = { op: 'profile', profile: String(ctx.flags['profile'] || '') as Profile };
      else
        change = {
          op: op === 'registry.add' ? 'add' : 'update',
          identity: (await parseIdentities(ctx, 'identity-file'))[0] as never,
        };
      issued = await registryChallenge(ctx.cwd, { ...base, change }, options);
    } else throw new FokerError('FKR-INP-001', `${op} no se emite desde la CLI en FTIE-3`);
    const path = await writeChallenge(ctx, issued.challenge);
    return challengeResult(ctx, issued.challenge, path);
  },
};

const sign: Command = {
  name: 'auth sign',
  description: 'Firma un desafío con ssh-keygen -Y sign en el terminal de la persona',
  flags,
  maxArgs: 1,
  async run(ctx) {
    const path = ctx.args[0];
    if (!path) throw new FokerError('FKR-INP-001', 'Falta la ruta del desafío');
    if (ctx.nonInteractive || !ctx.confirm)
      throw new FokerError(
        'FKR-POL-010',
        'auth sign exige un terminal interactivo de la persona (nunca una sesión de agente)',
      );
    const key = ctx.flags['key'] ? String(ctx.flags['key']) : '';
    if (!key) throw new FokerError('FKR-INP-001', 'Falta --key <ruta de la clave>');
    const file = resolve(ctx.cwd, path);
    const c = parseChallenge(await readFile(file, 'utf8'));
    ctx.display(describeChallenge(c));
    if (!(await ctx.confirm('¿Firmar exactamente esto? [s/N] ')))
      throw new FokerError('FKR-POL-010', 'Firma cancelada');
    await signFile({
      keyPath: resolve(ctx.cwd, key),
      file,
      interactive: true,
      useAgent: Boolean(ctx.flags['use-agent']),
    });
    return {
      data: { signature: relative(ctx.cwd, `${file}.sig`), challenge_digest: challengeDigest(c) },
      warnings: [],
      exitCode: 0,
    };
  },
};

const verify: Command = {
  name: 'auth verify',
  description: 'Verifica un desafío firmado contra el estado actual sin consumirlo',
  flags,
  maxArgs: 1,
  async run(ctx) {
    const auth = await readSigned(ctx);
    const c = auth.challenge;
    try {
      let verified: { identity: { id: string }; level: string; variant: string };
      const spec = OPERATION_SPECS[c.operation];
      if (spec.subject === 'task' && c.subject.kind === 'task')
        verified = await store(ctx).checkAuthorization(c.subject.task_id, auth);
      else {
        const mode = await resolveAuthz(ctx.cwd, authzOptions(ctx));
        if (mode.mode !== 'enforced') throw new AuthorizationError('registry_missing', 'Sin registro de autorización');
        const subject =
          spec.subject === 'trust'
            ? await trustSubject(ctx.cwd, configPath(ctx))
            : c.subject.kind === 'item'
              ? await resumeSubject(ctx.cwd, c.subject.item_id)
              : { kind: 'registry' as const, registry_head: mode.state.head, seq: mode.state.seq };
        verified = await verifyAuthorization(
          mode,
          auth,
          { operation: c.operation, subject, worktree: spec.subject !== 'registry' },
          authzOptions(ctx),
        );
      }
      return {
        data: {
          valid: true,
          operation: c.operation,
          identity: verified.identity.id,
          level: verified.level,
          variant: verified.variant,
        },
        warnings: [],
        exitCode: 0,
        human: `válida: ${c.operation} por ${verified.identity.id} (${verified.level}/${verified.variant})\n`,
      };
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      return {
        data: { valid: false, operation: c.operation, reason: error.reason, details: error.details },
        warnings: [],
        exitCode: 6,
        human: `no válida (${error.reason}): ${error.message}\n`,
      };
    }
  },
};

const apply: Command = {
  name: 'auth apply',
  description: 'Aplica un cambio de registro firmado (génesis, alta, actualización, revocación, perfil)',
  flags,
  maxArgs: 1,
  async run(ctx) {
    const auth = await readSigned(ctx);
    if (OPERATION_SPECS[auth.challenge.operation].subject !== 'registry')
      throw new FokerError(
        'FKR-INP-001',
        'auth apply solo aplica cambios de registro; usa task approve/reject/unblock o trust',
      );
    if (auth.challenge.operation === 'registry.genesis' && (ctx.nonInteractive || !ctx.confirm))
      throw new FokerError('FKR-POL-010', 'El génesis se aplica en un terminal interactivo de la persona');
    if (!ctx.nonInteractive) ctx.display(describeChallenge(auth.challenge));
    if (
      auth.challenge.operation === 'registry.genesis' &&
      !(await ctx.confirm?.('¿Crear el registro con estas identidades? [s/N] '))
    )
      throw new FokerError('FKR-POL-010', 'Génesis cancelado');
    const result = await applyRegistryChange(ctx.cwd, auth, authzOptions(ctx));
    const proposal =
      auth.challenge.operation === 'registry.genesis'
        ? `Ancla local fijada en ${anchorsPath(ctx.trustBaseDir)}.\nPara que el ancla viaje con el repositorio (raíz de confianza versionada), añade tú a foker.config.yaml:\n\nauthorization:\n  anchor: ${result.genesis}\n`
        : '';
    return {
      data: {
        applied: auth.challenge.operation,
        head: result.head,
        genesis: result.genesis,
        identities: result.identities.length,
      },
      warnings: [],
      exitCode: 0,
      human: `registro actualizado: ${auth.challenge.operation} · cabeza ${result.head}\n${proposal}`,
    };
  },
};

const invalidateCommand: Command = {
  name: 'auth invalidate',
  description: 'Invalida un desafío pendiente (no podrá consumirse aunque se firme)',
  flags: [flag('reason', 'string', 'Motivo')],
  maxArgs: 1,
  async run(ctx) {
    const path = ctx.args[0];
    if (!path) throw new FokerError('FKR-INP-001', 'Falta la ruta del desafío');
    const c = parseChallenge(await readFile(resolve(ctx.cwd, path), 'utf8'));
    const mode = await resolveAuthz(ctx.cwd, authzOptions(ctx));
    if (!mode.commonDir) throw new FokerError('FKR-INP-001', 'Sin repositorio Git no hay desafíos que invalidar');
    await invalidate(mode.commonDir, challengeDigest(c), String(ctx.flags['reason'] || 'invalidado por la persona'));
    return { data: { invalidated: challengeDigest(c) }, warnings: [], exitCode: 0 };
  },
};

const doctor: Command = {
  name: 'auth doctor',
  description: 'Diagnóstico de OpenSSH, registro, anclas, permisos y garantías reales',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    const checks: { check: string; status: 'ok' | 'warn' | 'fail'; detail: string }[] = [];
    const ssh = await sshCapabilities();
    checks.push({
      check: 'openssh',
      status: ssh.supported ? 'ok' : 'fail',
      detail: ssh.available ? `${ssh.version} (mínimo 8.2 para -Y verify y FIDO2)` : 'ssh no disponible',
    });
    let mode: Awaited<ReturnType<typeof resolveAuthz>> | null = null;
    try {
      mode = await resolveAuthz(ctx.cwd, authzOptions(ctx));
      checks.push({
        check: 'mode',
        status: mode.mode === 'enforced' ? 'ok' : 'warn',
        detail: mode.mode === 'enforced' ? `enforced, perfil ${mode.profile}` : `legacy: ${LEVELS.L1.not}`,
      });
    } catch (error) {
      checks.push({ check: 'mode', status: 'fail', detail: (error as Error).message });
    }
    if (mode?.mode === 'enforced') {
      checks.push({
        check: 'anchor',
        status: mode.anchors.config ? 'ok' : 'warn',
        detail: mode.anchors.config
          ? 'ancla versionada en foker.config.yaml'
          : 'solo ancla local: un proceso del mismo usuario puede sustituir registro y ancla; fija authorization.anchor',
      });
      for (const path of [registryPath(mode.commonDir), anchorsPath(ctx.trustBaseDir)]) {
        const st = await lstat(path).catch(() => null);
        if (st)
          checks.push({
            check: 'permissions',
            status: (st.mode & 0o022) === 0 && !st.isSymbolicLink() ? 'ok' : 'fail',
            detail: `${path} ${(st.mode & 0o777).toString(8)}`,
          });
      }
      const software = [...mode.state.identities.values()].filter(
        (i) =>
          i.status === 'active' &&
          !i.public_key.startsWith('sk-') &&
          i.operations.some((o) => OPERATION_SPECS[o].humanOnly),
      );
      if (software.length)
        checks.push({
          check: 'credentials',
          status: 'warn',
          detail: `${software.map((i) => i.id).join(', ')}: clave software (L2a). Si el agente puede usarla (sin passphrase o en ssh-agent sin -c) no prueba intervención humana`,
        });
      const replay = await listReplayState(mode.commonDir);
      const interrupted = replay.consumed.filter((c) => c.status === 'consuming');
      if (interrupted.length)
        checks.push({
          check: 'replay',
          status: 'warn',
          detail: `${interrupted.length} consumos interrumpidos: pide un desafío nuevo`,
        });
    }
    if (ctx.env['SSH_AUTH_SOCK'])
      checks.push({
        check: 'ssh-agent',
        status: 'warn',
        detail: 'SSH_AUTH_SOCK presente: una clave cargada sin confirmación (ssh-add -c) puede firmar sin la persona',
      });
    const failed = checks.some((c) => c.status === 'fail');
    return {
      data: { schema: 'foker.auth-doctor/1', checks },
      warnings: [],
      exitCode: failed ? 6 : 0,
      human: `${checks.map((c) => `${c.status.padEnd(4)} ${c.check}: ${c.detail}`).join('\n')}\n`,
    };
  },
};

export const authCommands: Command[] = [status, doctor, identities, challenge, sign, verify, apply, invalidateCommand];
