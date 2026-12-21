/**
 * FTIE-3 · Pruebas adversariales de autorización. Repositorios, anclas y claves sintéticas en temporales:
 * nunca se usa la configuración ni las claves de la persona. FIDO2 físico no se ejercita (no hay llave):
 * solo se prueban las reglas de perfil que lo exigen.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { applyRegistryChange, genesisChallenge, registryChallenge } from '../src/authz/admin.js';
import { resolveAuthz } from '../src/authz/authority.js';
import { type AuthzChallenge, buildChallenge, challengeBytes, parseChallenge } from '../src/authz/challenge.js';
import { AuthorizationError } from '../src/authz/model.js';
import { readRegistry, registryPath, validateIdentity } from '../src/authz/registry.js';
import { consume, listReplayState, recordPending } from '../src/authz/replay.js';
import { parseSignature, signFile, sshCapabilities, verifySignature } from '../src/authz/sshsig.js';
import {
  approveLegacyTrust,
  grantTrust,
  isTrustedAuthorized,
  trustChallenge,
  trustState,
  trustStatus,
} from '../src/authz/trust.js';
import { loadConfig } from '../src/config.js';
import { verifyCommit } from '../src/integrity/verify-commit.js';
import { TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

interface Key {
  priv: string;
  pub: string;
}
const keys = mkdtempSync(join(tmpdir(), 'ftie3-keys-'));
afterAll(() => rmSync(keys, { recursive: true, force: true }));
const keyCache = new Map<string, Key>();
function key(name: string, type = 'ed25519'): Key {
  const cached = keyCache.get(`${name}:${type}`);
  if (cached) return cached;
  const priv = join(keys, `${name}-${type}`);
  if (!existsSync(priv)) execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', name, '-f', priv]);
  const k = { priv, pub: readFileSync(`${priv}.pub`, 'utf8').trim() };
  keyCache.set(`${name}:${type}`, k);
  return k;
}
const identity = (id: string, type: string, k: Key, operations: string[], extra: Record<string, unknown> = {}) => ({
  id,
  type,
  public_key: k.pub,
  operations,
  scope: { repos: ['*'] },
  assurance: 'L2',
  key_options: { verify_required: false },
  status: 'active',
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: null,
  revocation: null,
  ...extra,
});
const ADMIN_OPS = [
  'registry.genesis',
  'registry.add',
  'registry.update',
  'registry.revoke',
  'security.level',
  'trust.grant',
];
const APPROVER_OPS = ['task.approve', 'task.reject', 'task.unblock', 'task.scope_expand'];

async function signC(challenge: AuthzChallenge, k: Key, namespace?: string): Promise<string> {
  const dir = temp('ftie3-sig-');
  const file = join(dir, 'c.json');
  writeFileSync(file, challengeBytes(challenge));
  return signFile({ keyPath: k.priv, file, ...(namespace ? { namespace } : {}) });
}

const CHECK =
  "import { readFileSync } from 'node:fs'; if (readFileSync('src/a.ts','utf8').includes('BAD')) process.exit(1);\n";

async function repo(options: { snapshot?: boolean } = {}) {
  const root = temp('ftie3-repo-');
  const base = temp('ftie3-base-');
  const tools = temp('ftie3-tools-');
  writeFileSync(join(tools, 'check.mjs'), CHECK);
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    [
      'version: 1',
      'validation:',
      ...(options.snapshot === false ? [] : ['  isolation: { mode: snapshot }']),
      '  profiles:',
      '    default: { checks: [content] }',
      '  checks:',
      `    content: { run: ["node", ${JSON.stringify(join(tools, 'check.mjs'))}], timeout_s: 60 }`,
      '',
    ].join('\n'),
  );
  write('.gitignore', 'dist/\n');
  write('AGENTS.md', '# Reglas\n');
  write('src/a.ts', 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  const store = new TaskStore(root, { authzBaseDir: base });
  return { root, base, write, store };
}

/** Tarea en AWAITING_APPROVAL (cambio en AGENTS.md) con evidencia sellada. Se hace antes del génesis. */
async function awaiting(r: Awaited<ReturnType<typeof repo>>) {
  const task = await r.store.begin({ description: 'ftie3', scope: { paths: ['**'] } });
  r.write('AGENTS.md', '# Reglas\n- nueva\n');
  const result = await submitTask(r.root, task.task_id, { trustBaseDir: r.base });
  expect(result.state).toBe('AWAITING_APPROVAL');
  return task.task_id;
}

async function genesis(
  r: { root: string; base: string },
  profile: 'standard' | 'high' = 'standard',
  extra: unknown[] = [],
) {
  const admin = key('admin');
  const approver = key('approver');
  const identities = [
    identity('admin', 'policy_admin', admin, ADMIN_OPS),
    identity('approver', 'approver', approver, APPROVER_OPS),
    ...extra,
  ];
  const { challenge } = await genesisChallenge(
    r.root,
    { identities, profile, authorizer: 'admin', requester: 'cli:test' },
    { baseDir: r.base },
  );
  await applyRegistryChange(r.root, { challenge, signature: await signC(challenge, admin) }, { baseDir: r.base });
  return { admin, approver };
}

async function approveChallenge(
  r: Awaited<ReturnType<typeof repo>>,
  id: string,
  authorizer = 'approver',
  op = 'task.approve',
) {
  return (await r.store.challenge(id, op as 'task.approve', { authorizer, requester: 'cli:test' })).challenge;
}

const reason = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (error) {
    return error instanceof AuthorizationError ? error.reason : `other:${(error as Error).message}`;
  }
};

describe('SSHSIG provider', () => {
  it('OpenSSH del sistema admite -Y verify', async () => {
    const caps = await sshCapabilities();
    if (!caps.supported) {
      const probe = spawnSync('ssh', ['-V'], { encoding: 'utf8', env: { PATH: process.env['PATH'], LC_ALL: 'C' } });
      const keygen = spawnSync('ssh-keygen', ['-Y', 'find-principals'], { encoding: 'utf8' });
      throw new Error(
        `OpenSSH no soportado: caps=${JSON.stringify(caps)} ssh-V=${JSON.stringify([probe.status, probe.stdout, probe.stderr, String(probe.error)])} keygen=${JSON.stringify([keygen.status, keygen.stderr?.slice(0, 200), String(keygen.error)])}`,
      );
    }
    expect(caps.supported).toBe(true);
  });

  it('verifica una firma válida y rechaza namespace, mensaje, firmante y algoritmo distintos', async () => {
    const a = key('alice');
    const b = key('bob');
    const dir = temp('ftie3-raw-');
    const file = join(dir, 'm');
    writeFileSync(file, 'hola\n');
    const sig = await signFile({ keyPath: a.priv, file });
    const ok = await verifySignature({
      message: Buffer.from('hola\n'),
      signature: sig,
      principal: 'alice',
      publicKey: a.pub,
    });
    expect(ok.parsed.publicKey.type).toBe('ssh-ed25519');
    expect(ok.userPresence).toBeNull();
    expect(
      await reason(
        verifySignature({ message: Buffer.from('adiós\n'), signature: sig, principal: 'alice', publicKey: a.pub }),
      ),
    ).toBe('signature_invalid');
    expect(
      await reason(
        verifySignature({ message: Buffer.from('hola\n'), signature: sig, principal: 'bob', publicKey: b.pub }),
      ),
    ).toBe('signer_mismatch');
    writeFileSync(join(dir, 'm2'), 'hola\n');
    const ns = await signFile({ keyPath: a.priv, file: join(dir, 'm2'), namespace: 'git' });
    expect(
      await reason(
        verifySignature({ message: Buffer.from('hola\n'), signature: ns, principal: 'alice', publicKey: a.pub }),
      ),
    ).toBe('namespace_mismatch');
    const rsa = key('rsa', 'rsa');
    expect(await reason(Promise.resolve().then(() => validateIdentity(identity('rr', 'approver', rsa, []))))).toBe(
      'algorithm_not_allowed',
    );
    const tampered = sig.replace(/[A-Za-z](?=[A-Za-z0-9+/=]*\n-----END)/, (c) => (c === 'A' ? 'B' : 'A'));
    expect(
      await reason(
        verifySignature({ message: Buffer.from('hola\n'), signature: tampered, principal: 'alice', publicKey: a.pub }),
      ),
    ).toMatch(/signature_invalid|signer_mismatch|algorithm_not_allowed/);
    expect(() => parseSignature('-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----')).toThrow(
      AuthorizationError,
    );
  });
});

describe('Authorization Registry y bootstrap', () => {
  it('reglas de tipo: un agente o CI no pueden tener operaciones humanas', () => {
    const k = key('agent');
    expect(() => validateIdentity(identity('bot', 'agent', k, ['task.approve']))).toThrow(/no puede tener/);
    expect(() => validateIdentity(identity('ci-bot', 'ci', k, ['task.approve']))).toThrow(/no puede tener/);
    expect(validateIdentity(identity('ci-bot', 'ci', k, ['trust.grant'])).type).toBe('ci');
    expect(() => validateIdentity(identity('xx', 'approver', k, [], { assurance: 'L3' }))).toThrow(/L3/);
    expect(() =>
      validateIdentity(identity('xx', 'approver', k, [], { key_options: { verify_required: true } })),
    ).toThrow(/FIDO2/);
  });

  it('sin registro ni ancla el modo es legacy; con génesis pasa a enforced y fija el ancla', async () => {
    const r = await repo();
    expect((await resolveAuthz(r.root, { baseDir: r.base })).mode).toBe('legacy');
    await genesis(r);
    const mode = await resolveAuthz(r.root, { baseDir: r.base });
    expect(mode.mode).toBe('enforced');
    if (mode.mode !== 'enforced') return;
    expect(mode.anchors.user).toBe(mode.state.genesis);
    expect(mode.state.identities.get('approver')?.operations).toContain('task.approve');
  });

  it('un agente no se registra como aprobador editando el registro: falla cerrado', async () => {
    const r = await repo();
    await genesis(r);
    const info = await resolveAuthz(r.root, { baseDir: r.base });
    const doc = await readRegistry(info.commonDir);
    const forged = JSON.parse(JSON.stringify(doc));
    forged.entries[0].challenge.params.change.identities.push(identity('evil', 'approver', key('evil'), APPROVER_OPS));
    writeFileSync(registryPath(info.commonDir), JSON.stringify(forged));
    expect(await reason(resolveAuthz(r.root, { baseDir: r.base }))).toBe('signature_invalid');
    // Sustituir el registro entero por uno propio no coincide con el ancla.
    rmSync(registryPath(info.commonDir));
    const other = await repo();
    const evil = key('evil');
    const { challenge } = await genesisChallenge(
      r.root,
      {
        identities: [identity('evil', 'policy_admin', evil, ADMIN_OPS)],
        profile: 'standard',
        authorizer: 'evil',
        requester: 'agent',
      },
      { baseDir: other.base },
    );
    await applyRegistryChange(r.root, { challenge, signature: await signC(challenge, evil) }, { baseDir: other.base });
    expect(await reason(resolveAuthz(r.root, { baseDir: r.base }))).toBe('anchor_mismatch');
    // Borrar el registro con ancla presente no devuelve al modo legacy.
    rmSync(registryPath(info.commonDir));
    expect(await reason(resolveAuthz(r.root, { baseDir: r.base }))).toBe('registry_missing');
  });

  it('un registro sin ancla no es raíz de confianza; el ancla de la configuración también se exige', async () => {
    const r = await repo();
    await genesis(r);
    const mode = await resolveAuthz(r.root, { baseDir: r.base });
    if (mode.mode !== 'enforced') throw new Error('enforced');
    rmSync(join(r.base, 'foker', 'authz-anchors.json'));
    expect(await reason(resolveAuthz(r.root, { baseDir: r.base }))).toBe('registry_unanchored');
    r.write(
      'foker.config.yaml',
      `${readFileSync(join(r.root, 'foker.config.yaml'), 'utf8')}authorization:\n  anchor: sha256:${'0'.repeat(64)}\n`,
    );
    expect(await reason(resolveAuthz(r.root, { baseDir: r.base }))).toBe('anchor_mismatch');
    r.write(
      'foker.config.yaml',
      readFileSync(join(r.root, 'foker.config.yaml'), 'utf8').replace(
        `sha256:${'0'.repeat(64)}`,
        mode.state.genesis as string,
      ),
    );
    expect((await resolveAuthz(r.root, { baseDir: r.base })).mode).toBe('enforced');
  });

  it('alta, revocación y reducción del nivel de seguridad exigen policy_admin con el perfil vigente', async () => {
    const r = await repo();
    const { admin, approver } = await genesis(r);
    const dev = key('dev');
    // Un aprobador no puede añadir identidades ni bajar el perfil.
    const add = await reason(
      registryChallenge(
        r.root,
        {
          change: { op: 'add', identity: identity('dev', 'developer', dev, ['task.reject']) as never },
          authorizer: 'approver',
          requester: 'x',
        },
        { baseDir: r.base },
      ),
    );
    expect(add).toBe('operation_not_allowed');
    expect(
      await reason(
        registryChallenge(
          r.root,
          { change: { op: 'profile', profile: 'legacy' }, authorizer: 'admin', requester: 'x' },
          { baseDir: r.base },
        ),
      ),
    ).toBe('profile_invalid');
    // Alta firmada por el admin.
    const added = await registryChallenge(
      r.root,
      {
        change: { op: 'add', identity: identity('dev', 'developer', dev, ['task.reject']) as never },
        authorizer: 'admin',
        requester: 'x',
      },
      { baseDir: r.base },
    );
    // Firmar con la clave del aprobador un desafío que nombra al admin: falsificación de identidad.
    expect(
      await reason(
        applyRegistryChange(
          r.root,
          { challenge: added.challenge, signature: await signC(added.challenge, approver) },
          { baseDir: r.base },
        ),
      ),
    ).toBe('signer_mismatch');
    const fresh = await registryChallenge(
      r.root,
      {
        change: { op: 'add', identity: identity('dev', 'developer', dev, ['task.reject']) as never },
        authorizer: 'admin',
        requester: 'x',
      },
      { baseDir: r.base },
    );
    await applyRegistryChange(
      r.root,
      { challenge: fresh.challenge, signature: await signC(fresh.challenge, admin) },
      { baseDir: r.base },
    );
    // El primer desafío de alta ya no corresponde a la cabeza del registro.
    expect(
      await reason(
        applyRegistryChange(
          r.root,
          { challenge: added.challenge, signature: await signC(added.challenge, admin) },
          { baseDir: r.base },
        ),
      ),
    ).toBe('subject_mismatch');
    // Subir a high y después intentar bajar con una clave software: high exige FIDO2 con UV.
    const up = await registryChallenge(
      r.root,
      { change: { op: 'profile', profile: 'high' }, authorizer: 'admin', requester: 'x' },
      { baseDir: r.base },
    );
    await applyRegistryChange(
      r.root,
      { challenge: up.challenge, signature: await signC(up.challenge, admin) },
      { baseDir: r.base },
    );
    const down = await registryChallenge(
      r.root,
      { change: { op: 'profile', profile: 'standard' }, authorizer: 'admin', requester: 'x' },
      { baseDir: r.base },
    );
    expect(
      await reason(
        applyRegistryChange(
          r.root,
          { challenge: down.challenge, signature: await signC(down.challenge, admin) },
          { baseDir: r.base },
        ),
      ),
    ).toBe('fido2_required');
    expect((await resolveAuthz(r.root, { baseDir: r.base })).profile).toBe('high');
  });
});

describe('Aprobación de tareas (R3, R3c, R4 en modo enforced)', () => {
  it('firma válida: COMPLETED con L2, actor id:approver y autorización registrada', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    const c = await approveChallenge(r, id);
    const task = await r.store.approve(id, 'cli:test', undefined, {
      authorization: { challenge: c, signature: await signC(c, key('approver')) },
    });
    expect(task.state).toBe('COMPLETED');
    expect(task.approvals.at(-1)).toMatchObject({ action: 'approve', actor: 'id:approver' });
    const event = (await r.store.ledger(id)).at(-1);
    expect(event).toMatchObject({ to: 'COMPLETED', actor: 'id:approver', assurance: 'L2' });
    expect(event?.authorization?.variant).toBe('L2a');
    expect(existsSync(join(r.root, event?.authorization?.ref as string))).toBe(true);
    expect(await r.store.verifyLedger(id)).toBe(true);
  });

  it('API directa, actor inventado o TTY simulado no aprueban: exigen firma', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    expect(await reason(r.store.approve(id, 'cli:alguien-que-no-existe'))).toBe('signature_required');
    expect(await reason(r.store.approve(id, 'cli:luis', undefined, { assurance: 'L1' }))).toBe('signature_required');
    expect(await reason(r.store.unblock(id, 'cli:luis'))).toBe('signature_required');
    expect((await r.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
  });

  it('firmante no autorizado, identidad falsificada y operación distinta', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    // El admin no tiene task.approve.
    expect(await reason(approveChallenge(r, id, 'admin'))).toBe('operation_not_allowed');
    const c = await approveChallenge(r, id);
    // Desafío del aprobador firmado con otra clave.
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, key('admin')) },
        }),
      ),
    ).toBe('signer_mismatch');
    // Desafío de approve presentado como reject.
    expect(
      await reason(
        r.store.reject(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, key('approver')) },
        }),
      ),
    ).toBe('operation_mismatch');
    // Firma inválida (desafío alterado tras firmar: otro nonce).
    const sig = await signC(c, key('approver'));
    const altered = { ...c, nonce: 'AAAAAAAAAAAAAAAAAAAAAA' };
    expect(
      await reason(r.store.approve(id, 'cli:x', undefined, { authorization: { challenge: altered, signature: sig } })),
    ).toBe('signature_invalid');
  });

  it('otro repositorio, otro intento, otro árbol, otra evidencia y otra política', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    const approver = key('approver');
    const c = await approveChallenge(r, id);
    // Otro repositorio: mismo contenido, distinto repo_id.
    const foreign = { ...c, repo_id: `sha256:${'1'.repeat(64)}` };
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: foreign, signature: await signC(foreign, approver) },
        }),
      ),
    ).toBe('repo_mismatch');
    // Política cambiada después del desafío.
    const cfg = readFileSync(join(r.root, 'foker.config.yaml'), 'utf8');
    r.write('foker.config.yaml', `${cfg}policy:\n  approval_required:\n    paths: ["docs/**"]\n`);
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, approver) },
        }),
      ),
    ).toBe('config_changed');
    // FTIE-4: el Approval Integrity Gate invalida la espera; hay que revalidar.
    expect((await r.store.get(id)).state).toBe('RUNNING');
    r.write('foker.config.yaml', cfg);
    // Nueva validación con otro árbol y otra evidencia: el desafío viejo ya no vale.
    // En enforced la confianza legacy ya no vale: el resubmit exige trust firmado (si no, BLOCKED).
    const tc = await trustChallenge(r.root, { authorizer: 'admin', requester: 'x' }, { trustBaseDir: r.base });
    await grantTrust(
      r.root,
      { challenge: tc.challenge, signature: await signC(tc.challenge, key('admin')) },
      { trustBaseDir: r.base },
    );
    r.write('AGENTS.md', '# Reglas\n- otra\n');
    expect((await submitTask(r.root, id, { trustBaseDir: r.base })).state).toBe('AWAITING_APPROVAL');
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, approver) },
        }),
      ),
    ).toBe('subject_mismatch');
    const fresh = await approveChallenge(r, id);
    expect(fresh.subject.kind === 'task' && fresh.subject.attempt).toBe(1);
    expect(JSON.stringify(fresh.subject)).not.toBe(JSON.stringify(c.subject));
  });

  it('isolation: en standard aprobar exige evidencia de snapshot (sin degradación silenciosa a in_place)', async () => {
    const r = await repo({ snapshot: false });
    const id = await awaiting(r);
    await genesis(r);
    expect(await reason(approveChallenge(r, id))).toBe('isolation_required');
  });

  it('caducidad, replay y carrera de consumo', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    const approver = key('approver');
    const c = await approveChallenge(r, id);
    const signature = await signC(c, approver);
    const late = new TaskStore(r.root, { authzBaseDir: r.base, clock: () => Date.parse(c.expires_at) + 1000 });
    expect(await reason(late.approve(id, 'cli:x', undefined, { authorization: { challenge: c, signature } }))).toBe(
      'challenge_expired',
    );
    // Dos procesos consumen a la vez la misma autorización: solo uno gana.
    const results = await Promise.all(
      [0, 1].map(() =>
        reason(
          new TaskStore(r.root, { authzBaseDir: r.base }).approve(id, 'cli:x', undefined, {
            authorization: { challenge: c, signature },
          }),
        ),
      ),
    );
    expect(results.filter((x) => x === 'ok')).toHaveLength(1);
    expect(results.find((x) => x !== 'ok')).toMatch(
      /replay|state_mismatch|other:Acción humana no permitida|other:Ledger ocupado/,
    );
    // Replay posterior.
    expect(
      await reason(r.store.approve(id, 'cli:x', undefined, { authorization: { challenge: c, signature } })),
    ).toMatch(/state_mismatch|other:/);
  });

  it('revocación: una identidad revocada ya no autoriza', async () => {
    const r = await repo();
    const id = await awaiting(r);
    const { admin } = await genesis(r);
    const approver = key('approver');
    const c = await approveChallenge(r, id);
    const rv = await registryChallenge(
      r.root,
      {
        change: { op: 'revoke', identity_id: 'approver', reason: 'clave perdida' },
        authorizer: 'admin',
        requester: 'x',
      },
      { baseDir: r.base },
    );
    await applyRegistryChange(
      r.root,
      { challenge: rv.challenge, signature: await signC(rv.challenge, admin) },
      { baseDir: r.base },
    );
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, approver) },
        }),
      ),
    ).toBe('identity_revoked');
  });

  it('FTIE-4: aprobación L2 → APPROVED → commit atestado; el verificador comprueba la firma y la revocación', async () => {
    const r = await repo();
    const task = await r.store.begin({ description: 'ftie4', scope: { paths: ['**'] } }, undefined, {
      commit_required: true,
    });
    const id = task.task_id;
    r.write('AGENTS.md', '# Reglas\n- nueva\n');
    expect((await submitTask(r.root, id, { trustBaseDir: r.base })).state).toBe('AWAITING_APPROVAL');
    const { admin } = await genesis(r);
    const approver = key('approver');
    const c = await approveChallenge(r, id);
    await r.store.approve(id, 'cli:x', undefined, {
      authorization: { challenge: c, signature: await signC(c, approver) },
    });
    expect((await r.store.get(id)).state).toBe('APPROVED');
    const out = await r.store.commit(id, { message: 'docs: reglas aprobadas' });
    expect(out.commit.attestation.level).toBe('L2');
    expect(out.commit.attestation.authorization?.identity).toBe('approver');
    const opts = { require: true, authzBaseDir: r.base };
    const v = await verifyCommit(r.root, 'HEAD', opts);
    expect(v.status).toBe('verified');
    expect(v.checks.find((x) => x.name === 'authorization')?.status).toBe('pass');
    // Revocada después de aprobar: la firma sigue siendo válida, el verificador lo indica.
    const rv = await registryChallenge(
      r.root,
      { change: { op: 'revoke', identity_id: 'approver', reason: 'rotación' }, authorizer: 'admin', requester: 'x' },
      { baseDir: r.base },
    );
    await applyRegistryChange(
      r.root,
      { challenge: rv.challenge, signature: await signC(rv.challenge, admin) },
      { baseDir: r.base },
    );
    // FTIE-6 (P1-11): sin ancla temporal confiable, la firma sigue siendo matemáticamente válida pero la validez
    // histórica no es demostrable: indeterminate (nunca verified), y nunca por `authorization.at`.
    const after = await verifyCommit(r.root, 'HEAD', opts);
    expect(after.status).toBe('indeterminate');
    expect(after.authorization).toMatchObject({
      signature: 'valid',
      identity: 'untrusted',
      historical: 'not_demonstrable',
    });
    expect(after.checks.find((x) => x.name === 'authorization')?.status).toBe('unavailable');
    // Desafío guardado alterado: deja de corresponder a la attestation.
    const file = join(r.root, out.commit.attestation.authorization?.ref as string);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify({ ...stored, challenge: { ...stored.challenge, nonce: 'AAAAAAAAAAAAAAAAAAAAAA' } }),
    );
    expect((await verifyCommit(r.root, 'HEAD', opts)).status).toBe('failed');
  });

  it('interrupción: si la transición falla tras consumir, la autorización queda gastada (falla cerrado)', async () => {
    const r = await repo();
    const id = await awaiting(r);
    await genesis(r);
    const c = await approveChallenge(r, id);
    const mode = await resolveAuthz(r.root, { baseDir: r.base });
    await expect(
      consume(mode.commonDir, c, 'sig', 'approver', async () => {
        throw new Error('corte simulado');
      }),
    ).rejects.toThrow('corte simulado');
    const state = await listReplayState(mode.commonDir);
    expect(state.consumed).toContainEqual(expect.objectContaining({ status: 'aborted' }));
    expect(
      await reason(
        r.store.approve(id, 'cli:x', undefined, {
          authorization: { challenge: c, signature: await signC(c, key('approver')) },
        }),
      ),
    ).toBe('replay');
    // Un desafío nuevo funciona.
    const fresh = await approveChallenge(r, id);
    const done = await r.store.approve(id, 'cli:x', undefined, {
      authorization: { challenge: fresh, signature: await signC(fresh, key('approver')) },
    });
    expect(done.state).toBe('COMPLETED');
  });

  it('desafíos no canónicos o con dominio distinto se rechazan', async () => {
    const r = await repo();
    await genesis(r);
    const mode = await resolveAuthz(r.root, { baseDir: r.base });
    if (mode.mode !== 'enforced') throw new Error('enforced');
    const c = buildChallenge({
      operation: 'trust.grant',
      profile: 'standard',
      repo_id: mode.repo_id,
      worktree_id: mode.worktree_id,
      subject: { kind: 'registry', registry_head: null, seq: 0 },
      requester: { actor: 'x' },
      authorizer: { identity: 'admin', type: 'policy_admin' },
      now: Date.now(),
    });
    expect(() => parseChallenge(JSON.stringify(c, null, 2))).toThrow(/canónica/);
    expect(() => parseChallenge(`${JSON.stringify({ ...c, domain: 'otro' })}\n`)).toThrow(/foker.authz/);
    expect(parseChallenge(challengeBytes(c).toString()).nonce).toBe(c.nonce);
  });
});

describe('Trust Authorization (R7)', () => {
  it('en enforced, TrustStore.approve por API no concede confianza; la firma sí, ligada a comandos y política', async () => {
    const r = await repo();
    const { admin } = await genesis(r);
    const hash = (await loadConfig(r.root)).commandsHash;
    expect(await isTrustedAuthorized(r.root, hash, { trustBaseDir: r.base })).toBe(false);
    await approveLegacyTrust(r.root, { trustBaseDir: r.base, approvedBy: 'agente' });
    const unsigned = await trustState(r.root, hash, { trustBaseDir: r.base });
    expect(unsigned.reason).toBe('trust_unsigned');
    expect(trustStatus(unsigned, true)).toBe('invalid_signature');
    const { challenge } = await trustChallenge(
      r.root,
      { authorizer: 'admin', requester: 'x' },
      { trustBaseDir: r.base },
    );
    const signature = await signC(challenge, admin);
    await grantTrust(r.root, { challenge, signature }, { trustBaseDir: r.base });
    expect(await trustState(r.root, hash, { trustBaseDir: r.base })).toMatchObject({
      trusted: true,
      assurance: 'L2',
      identity: 'admin',
    });
    // Replay del mismo desafío.
    expect(await reason(grantTrust(r.root, { challenge, signature }, { trustBaseDir: r.base }))).toBe('replay');
    // Cambio de comandos: la confianza deja de valer.
    r.write(
      'foker.config.yaml',
      readFileSync(join(r.root, 'foker.config.yaml'), 'utf8').replace('timeout_s: 60', 'timeout_s: 61'),
    );
    const changed = (await loadConfig(r.root)).commandsHash;
    expect((await trustState(r.root, changed, { trustBaseDir: r.base })).trusted).toBe(false);
  });

  it('ADR-056: el sujeto firmado incluye binding_digest; sin él, binding_missing; si cambia el script, binding_changed', async () => {
    const r = await repo({ snapshot: false });
    r.write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: { checks: [t] }\n  checks:\n    t: { run: [npm, test] }\n',
    );
    const pkg = (body: string) => r.write('package.json', JSON.stringify({ scripts: { test: body } }));
    pkg('node a.js');
    const { admin } = await genesis(r);
    const hash = (await loadConfig(r.root)).commandsHash;
    const { challenge } = await trustChallenge(
      r.root,
      { authorizer: 'admin', requester: 'x' },
      { trustBaseDir: r.base },
    );
    expect((challenge.subject as { binding_digest?: string }).binding_digest).toMatch(/^sha256:/);
    await grantTrust(r.root, { challenge, signature: await signC(challenge, admin) }, { trustBaseDir: r.base });
    expect((await trustState(r.root, hash, { trustBaseDir: r.base })).trusted).toBe(true);
    // Unrelated edits keep trust; a changed script body does not, and says what changed.
    r.write('README.md', 'docs');
    expect((await trustState(r.root, hash, { trustBaseDir: r.base })).trusted).toBe(true);
    pkg('node evil.js');
    expect(await trustState(r.root, hash, { trustBaseDir: r.base })).toMatchObject({
      trusted: false,
      reason: 'binding_changed',
      binding: { changed: ['package.json#scripts.test'] },
    });
    pkg('node a.js');
    expect((await trustState(r.root, hash, { trustBaseDir: r.base })).trusted).toBe(true);
    // An entry signed before ADR-056 (subject without binding_digest) is never trusted nor upgraded.
    const file = join(r.base, 'foker', 'trust.json');
    const entries = JSON.parse(readFileSync(file, 'utf8')) as {
      authorization: { challenge: { subject: Record<string, unknown> } };
    }[];
    delete entries[0]?.authorization.challenge.subject['binding_digest'];
    const old = `${JSON.stringify(entries)}\n`;
    writeFileSync(file, old);
    expect(await trustState(r.root, hash, { trustBaseDir: r.base })).toMatchObject({
      trusted: false,
      reason: 'binding_missing',
    });
    expect(readFileSync(file, 'utf8')).toBe(old);
  });

  it('legacy conserva el comportamiento anterior y lo declara L1', async () => {
    const r = await repo();
    const hash = (await loadConfig(r.root)).commandsHash;
    expect(await trustState(r.root, hash, { trustBaseDir: r.base })).toMatchObject({
      trusted: true,
      mode: 'legacy',
      assurance: 'L1',
    });
  });
});

describe('Compatibilidad legacy', () => {
  it('sin registro, approve por actor cli: sigue funcionando y queda marcado como L0/L1', async () => {
    const r = await repo();
    const id = await awaiting(r);
    const task = await r.store.approve(id, 'cli:test', undefined, { assurance: 'L1' });
    expect(task.state).toBe('COMPLETED');
    expect(task.approvals.at(-1)).toMatchObject({ actor: 'cli:test' });
    expect((await r.store.ledger(id)).at(-1)).toMatchObject({ actor: 'cli:test', assurance: 'L1' });
    expect(await r.store.verifyLedger(id)).toBe(true);
  });

  it('sin registro, una autorización firmada no se acepta (no hay quién la respalde)', async () => {
    const r = await repo();
    const id = await awaiting(r);
    const mode = await resolveAuthz(r.root, { baseDir: r.base });
    const c = buildChallenge({
      operation: 'task.approve',
      profile: 'legacy',
      repo_id: mode.repo_id,
      worktree_id: mode.worktree_id,
      subject: { kind: 'registry', registry_head: null, seq: 0 },
      requester: { actor: 'x' },
      authorizer: { identity: 'approver', type: 'approver' },
      now: Date.now(),
    });
    await recordPending(mode.commonDir, c);
    expect(
      await reason(r.store.approve(id, 'cli:x', undefined, { authorization: { challenge: c, signature: 'x' } })),
    ).toBe('registry_missing');
  });
});
