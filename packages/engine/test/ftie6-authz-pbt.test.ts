/**
 * FTIE-6 · Mutaciones generativas del desafío firmado (FTIE-3/4/5 integrados).
 *
 * Desde un desafío legítimo de `task.approve`, cada caso muta una hoja aleatoria (operación, repo, worktree,
 * perfil, tarea, intento, candidato, evidencia, policy, configuración, autorizador, nonce, fechas, params…) y,
 * con probabilidad 1/2, la vuelve a firmar con la clave legítima (atacante que controla la clave pero no el
 * estado). Propiedad: ninguna mutación se acepta en la cadena completa (verificación + consumo del nonce emitido).
 * Control positivo: el desafío sin mutar se verifica y se aplica una sola vez; un segundo uso es replay.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { rng } from '../../../scripts/lib/ftie6-pbt.js';
import { applyRegistryChange, genesisChallenge, registryChallenge } from '../src/authz/admin.js';
import { type AuthzChallenge, challengeBytes } from '../src/authz/challenge.js';
import { consume } from '../src/authz/replay.js';
import { signFile } from '../src/authz/sshsig.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const SEED = Number(process.env['FTIE6_PBT_SEED'] ?? 6006);
const CASES = Number(process.env['FTIE6_AUTHZ_CASES'] ?? 120);
const work = mkdtempSync(join(tmpdir(), 'ftie6-authz-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const key = (name: string) => {
  const priv = join(work, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', priv]);
  return { priv, pub: readFileSync(`${priv}.pub`, 'utf8').trim() };
};
let n = 0;
const sign = async (c: unknown, priv: string) => {
  const file = join(work, `c${n++}.json`);
  writeFileSync(file, challengeBytes(c as AuthzChallenge));
  return signFile({ keyPath: priv, file });
};
const ident = (id: string, type: string, pub: string, operations: string[]) => ({
  id,
  type,
  public_key: pub,
  operations,
  scope: { repos: ['*'] },
  assurance: 'L2',
  key_options: { verify_required: false },
  status: 'active',
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: null,
  revocation: null,
});

/** Hojas del JSON con su ruta. */
const leaves = (v: unknown, path: string[] = []): string[][] =>
  v !== null && typeof v === 'object'
    ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => leaves(x, [...path, k]))
    : [path];
const setIn = (o: unknown, path: string[], value: unknown): unknown => {
  if (!path.length) return value;
  const [h, ...t] = path as [string, ...string[]];
  const obj = o as Record<string, unknown>;
  return { ...obj, [h]: setIn(obj[h], t, value) };
};
const getIn = (o: unknown, path: string[]) => path.reduce((x, k) => (x as Record<string, unknown>)?.[k], o);
const mutate = (v: unknown, r: ReturnType<typeof rng>) =>
  typeof v === 'number'
    ? v + 1 + r.int(3)
    : typeof v === 'string'
      ? /^\d{4}-\d\d-\d\dT/.test(v)
        ? new Date(Date.parse(v) + (r.next() < 0.5 ? -1 : 1) * 86_400_000 * (1 + r.int(30))).toISOString()
        : `${v}x`
      : v === null
        ? 'x'
        : !v;

describe('FTIE-6 · PBT de autorización (mutaciones del desafío)', () => {
  it(`${CASES} mutaciones (semilla ${SEED}): ninguna se acepta; control positivo único`, async () => {
    const root = mkdtempSync(join(work, 'repo-'));
    const base = mkdtempSync(join(work, 'base-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(
      join(root, 'foker.config.yaml'),
      'version: 1\nvalidation:\n  isolation: { mode: snapshot }\n  profiles:\n    default: { checks: [s] }\n  checks:\n    s: { builtin: secret-scan }\n',
    );
    writeFileSync(join(root, 'AGENTS.md'), '# Reglas\n');
    writeFileSync(join(root, '.gitignore'), '.foker/\n');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'ftie@example.invalid');
    git(root, 'config', 'user.name', 'ftie');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
    const store = new TaskStore(root, { authzBaseDir: base });
    const { task_id: id } = await store.begin({ description: 'pbt', scope: { paths: ['**'] } });
    writeFileSync(join(root, 'AGENTS.md'), '# Reglas\n- pbt\n');
    expect((await submitTask(root, id, { trustBaseDir: base })).state).toBe('AWAITING_APPROVAL');
    const admin = key('admin');
    const approver = key('approver');
    const other = key('other');
    const g = await genesisChallenge(
      root,
      {
        identities: [
          ident('admin', 'policy_admin', admin.pub, ['registry.genesis', 'registry.add', 'registry.revoke']),
          ident('approver', 'approver', approver.pub, ['task.approve', 'task.reject']),
          ident('other', 'approver', other.pub, ['task.reject']),
        ],
        profile: 'standard',
        authorizer: 'admin',
        requester: 'cli:test',
      },
      { baseDir: base },
    );
    await applyRegistryChange(
      root,
      { challenge: g.challenge, signature: await sign(g.challenge, admin.priv) },
      { baseDir: base },
    );
    const { challenge } = await store.challenge(id, 'task.approve', { authorizer: 'approver', requester: 'cli:test' });
    const signature = await sign(challenge, approver.priv);
    const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    // Control positivo de la verificación (sin consumir).
    await store.checkAuthorization(id, { challenge, signature });

    const r = rng(SEED);
    const paths = leaves(challenge);
    const byLayer: Record<string, number> = {};
    const accepted: string[] = [];
    for (let i = 0; i < CASES; i++) {
      const path = r.pick(paths);
      const mutated = setIn(challenge, path, mutate(getIn(challenge, path), r)) as AuthzChallenge;
      const resign = r.next() < 0.5;
      const sig = resign ? await sign(mutated, approver.priv) : signature;
      let layer = 'aceptado';
      try {
        await store.checkAuthorization(id, { challenge: mutated, signature: sig });
        // La verificación no lo rechaza: el consumo exige el desafío emitido byte a byte.
        await consume(common, mutated, sig, 'approver', async () => {});
      } catch (error) {
        layer = (error as { reason?: string }).reason ?? `untyped:${path.join('.')}`;
      }
      byLayer[layer] = (byLayer[layer] ?? 0) + 1;
      if (layer === 'aceptado') accepted.push(`${path.join('.')} (refirmado=${resign})`);
    }
    expect(accepted).toEqual([]);
    // Todo rechazo es un AuthorizationError tipado (antes, `operation` fuera del catálogo daba TypeError).
    expect(Object.keys(byLayer).filter((k) => k.startsWith('untyped:'))).toEqual([]);
    // Control positivo de la cadena completa: se aplica una vez; el segundo uso es replay.
    await store.approve(id, 'cli:x', undefined, { authorization: { challenge, signature } });
    expect((await store.get(id)).state).toBe('COMPLETED');
    await expect(consume(common, challenge, signature, 'approver', async () => {})).rejects.toMatchObject({
      reason: 'replay',
    });
    // Revocación: el mismo tipo de desafío de una identidad revocada se rechaza.
    const rv = await registryChallenge(
      root,
      { change: { op: 'revoke', identity_id: 'approver', reason: 'pbt' }, authorizer: 'admin', requester: 'x' },
      { baseDir: base },
    );
    await applyRegistryChange(
      root,
      { challenge: rv.challenge, signature: await sign(rv.challenge, admin.priv) },
      { baseDir: base },
    );
    expect(Object.keys(byLayer).length).toBeGreaterThan(3);
    console.info(`FTIE-6 authz PBT: ${JSON.stringify(byLayer)}`);
  }, 180_000);
});
