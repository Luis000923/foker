/**
 * FTIE-6 · Contrato del verificador independiente (FSDE-P1-10 y FSDE-P1-11).
 *
 * verified / failed / indeterminate: ninguna garantía obligatoria no demostrable produce `verified`; lo exigido
 * lo decide la policy confiable del padre y el diff, no la attestation; una identidad revocada no se verifica por
 * una fecha declarada. Incluye controles positivos para que un verificador que rechaza todo no pase.
 * Repositorios, registro y claves sintéticos en temporales.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { applyRegistryChange, genesisChallenge, registryChallenge } from '../src/authz/admin.js';
import { type AuthzChallenge, challengeBytes, challengeDigest } from '../src/authz/challenge.js';
import { signFile } from '../src/authz/sshsig.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { canonicalDigest, sha256 } from '../src/integrity/canonical.js';
import { NOTES_REF } from '../src/integrity/commit.js';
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

const keys = mkdtempSync(join(tmpdir(), 'ftie6-keys-'));
afterAll(() => rmSync(keys, { recursive: true, force: true }));
const key = (name: string) => {
  const priv = join(keys, name);
  if (!existsSync(priv)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', priv]);
  return { priv, pub: readFileSync(`${priv}.pub`, 'utf8').trim() };
};
const identity = (id: string, type: string, pub: string, operations: string[]) => ({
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
const sign = async (challenge: AuthzChallenge | object, priv: string) => {
  const file = join(temp('ftie6-sig-'), 'c.json');
  writeFileSync(file, challengeBytes(challenge as AuthzChallenge));
  return signFile({ keyPath: priv, file });
};

async function repo() {
  const root = temp('ftie6-repo-');
  const base = temp('ftie6-base-');
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    [
      'version: 1',
      'validation:',
      '  isolation: { mode: snapshot }',
      '  profiles:',
      '    default: { checks: [secrets] }',
      '  checks:',
      '    secrets: { builtin: secret-scan }',
      '',
    ].join('\n'),
  );
  write('.gitignore', '.foker/\n');
  write('AGENTS.md', '# Reglas\n');
  write('package.json', '{"name":"x","version":"1.0.0","dependencies":{"a":"1"}}\n');
  write('src/a.ts', 'export const a = 1;\n');
  write('src/old.ts', 'export const old = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  const store = new TaskStore(root, { authzBaseDir: base });
  const opts = { require: true, authzBaseDir: base };
  /** Tarea con commit obligatorio sobre `path`; devuelve id y estado tras el submit. */
  const task = async (path: string, text: string) => {
    const { task_id } = await store.begin({ description: 'ftie6', scope: { paths: ['**'] } }, undefined, {
      commit_required: true,
    });
    write(path, text);
    const s = await submitTask(root, task_id, { trustBaseDir: base });
    return { id: task_id, state: s.state };
  };
  const genesis = async () => {
    const admin = key('admin');
    const approver = key('approver');
    const { challenge } = await genesisChallenge(
      root,
      {
        identities: [
          identity('admin', 'policy_admin', admin.pub, [
            'registry.genesis',
            'registry.add',
            'registry.update',
            'registry.revoke',
            'trust.grant',
          ]),
          identity('approver', 'approver', approver.pub, ['task.approve', 'task.reject']),
        ],
        profile: 'standard',
        authorizer: 'admin',
        requester: 'cli:test',
      },
      { baseDir: base },
    );
    await applyRegistryChange(root, { challenge, signature: await sign(challenge, admin.priv) }, { baseDir: base });
  };
  const approveL2 = async (id: string) => {
    const { challenge } = await store.challenge(id, 'task.approve', { authorizer: 'approver', requester: 'cli:test' });
    await store.approve(id, 'cli:x', undefined, {
      authorization: { challenge, signature: await sign(challenge, key('approver').priv) },
    });
  };
  const revoke = async (id: string) => {
    const rv = await registryChallenge(
      root,
      { change: { op: 'revoke', identity_id: id, reason: 'ftie6' }, authorizer: 'admin', requester: 'x' },
      { baseDir: base },
    );
    await applyRegistryChange(
      root,
      { challenge: rv.challenge, signature: await sign(rv.challenge, key('admin').priv) },
      { baseDir: base },
    );
  };
  const note = (rev: string) =>
    JSON.parse(git(root, 'notes', `--ref=${NOTES_REF}`, 'show', rev)) as Record<string, unknown>;
  /** Commit fuera de Foker con trailers y attestation forjada (digest recalculado) a partir de `base`. */
  const forge = (from: Record<string, unknown>, path: string, text: string, patch: Record<string, unknown> = {}) => {
    write(path, text);
    git(root, 'add', '-A');
    const parent = git(root, 'rev-parse', 'HEAD');
    git(
      root,
      'commit',
      '-q',
      '-m',
      `forjado\n\nFoker-Task: ${from['task_id']}\nFoker-Attempt: ${from['attempt']}\nFoker-Evidence: ${from['evidence_digest']}`,
    );
    const commit = git(root, 'rev-parse', 'HEAD');
    const { attestation_digest: _d, ...body } = {
      ...from,
      commit,
      tree: git(root, 'rev-parse', 'HEAD^{tree}'),
      parent,
      evidence_ref: '.foker/runs/inexistente/1/evidence.json',
      ...patch,
    } as Record<string, unknown>;
    execFileSync('git', ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', commit], {
      cwd: root,
      input: JSON.stringify({ ...body, attestation_digest: canonicalDigest(body) }),
    });
    return commit;
  };
  return { root, base, write, store, opts, task, genesis, approveL2, revoke, note, forge };
}
const check = (v: { checks: { name: string; status: string }[] }, name: string) =>
  v.checks.find((c) => c.name === name)?.status;

describe('FTIE-6 · verificador: controles positivos', () => {
  it('evidencia completa y autorización no exigida: verified, assurance declarative, authorization not_required', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 2;\n');
    expect(t.state).toBe('VALIDATED');
    await r.store.commit(t.id, { message: 'feat: a' });
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.status).toBe('verified');
    expect(v.assurance).toBe('declarative');
    expect(v.authorization?.required).toBe('not_required');
    expect(check(v, 'authorization')).toBe('not_required');
    expect(check(v, 'evidence')).toBe('pass');
  });

  it('enforced: aprobación L2 de una identidad confiable → verified, assurance signed (también con minAssurance)', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- nueva\n');
    expect(t.state).toBe('AWAITING_APPROVAL');
    await r.genesis();
    await r.approveL2(t.id);
    await r.store.commit(t.id, { message: 'docs: reglas' });
    const v = await verifyCommit(r.root, 'HEAD', { ...r.opts, minAssurance: 'signed' });
    expect(v.status).toBe('verified');
    expect(v.assurance).toBe('signed');
    expect(v.authorization).toMatchObject({
      required: 'required',
      signature: 'valid',
      identity: 'trusted',
      historical: 'covered_by_current_trust',
    });
  });

  it('cambio de versión en package.json sin tocar dependencias: no exige autorización', async () => {
    const r = await repo();
    const t = await r.task('package.json', '{"name":"x","version":"1.0.1","dependencies":{"a":"1"}}\n');
    await r.store.commit(t.id, { message: 'chore: versión' });
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.authorization?.required).toBe('not_required');
    expect(v.status).toBe('verified');
  });
});

describe('FTIE-6 · verificador: dependencias como gates.ts', () => {
  it('package.json: cambio de dependencias o borrado exigen autorización; añadido sin dependencias no', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 20;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    const none = { level: 'none', authorization: null };
    const deps = r.forge(
      r.note('HEAD'),
      'package.json',
      '{"name":"x","version":"1.0.0","dependencies":{"a":"2"}}\n',
      none,
    );
    expect((await verifyCommit(r.root, deps, r.opts)).authorization?.required).toBe('required');
    const added = r.forge(r.note(deps), 'sub/package.json', '{"name":"sub","version":"0.0.1"}\n', none);
    expect((await verifyCommit(r.root, added, r.opts)).authorization?.required).toBe('not_required');
    rmSync(join(r.root, 'sub/package.json'));
    const removed = r.forge(r.note(added), 'src/a.ts', 'export const a = 21;\n', none);
    const v = await verifyCommit(r.root, removed, r.opts);
    expect(v.authorization?.required).toBe('required');
    expect(v.authorization?.reasons.join()).toMatch(/sub\/package\.json: cambio de dependencias/);
  });
});

describe('FTIE-6 · verificador: evidencia (P1-10)', () => {
  it('evidencia obligatoria ausente → indeterminate (no verified); inválida → failed', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 3;\n');
    const out = await r.store.commit(t.id, { message: 'feat: a' });
    const runs = join(r.root, '.foker/runs', t.id);
    const ref = join(r.root, out.commit.attestation.evidence_ref);
    const saved = readFileSync(ref, 'utf8');
    writeFileSync(ref, '{ no es json');
    const bad = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(bad.status).toBe('failed');
    expect(check(bad, 'evidence')).toBe('fail');
    writeFileSync(ref, saved);
    rmSync(runs, { recursive: true, force: true });
    const gone = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(gone.status).toBe('indeterminate');
    expect(check(gone, 'evidence')).toBe('unavailable');
  });

  it('V1: attestation declarativa forjada sin evidencia → indeterminate; con evidencia ajena → failed', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 4;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    const legit = r.note('HEAD');
    const forged = r.forge(legit, 'src/a.ts', 'export const a = "forjado";\n');
    const v = await verifyCommit(r.root, forged, r.opts);
    expect(v.status).toBe('indeterminate');
    const withRef = r.forge(legit, 'src/a.ts', 'export const a = "forjado2";\n', {
      evidence_ref: legit['evidence_ref'],
    });
    expect((await verifyCommit(r.root, withRef, r.opts)).status).toBe('failed');
  });

  it('V4: clon sin .foker (CI) → indeterminate con evidencia unavailable', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 5;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    const ci = temp('ftie6-ci-');
    execFileSync('git', ['clone', '-q', r.root, ci]);
    execFileSync('git', ['fetch', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`], { cwd: ci });
    const v = await verifyCommit(ci, 'HEAD', { require: true });
    expect(v.status).toBe('indeterminate');
    expect(check(v, 'evidence')).toBe('unavailable');
    expect(check(v, 'tree')).toBe('pass');
  });
});

describe('FTIE-6 · verificador: autorización con policy confiable (P1-10)', () => {
  it('ruta con aprobación obligatoria y attestation level none → failed (autorización exigida ausente)', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 6;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    const forged = r.forge(r.note('HEAD'), 'AGENTS.md', '# Reglas\n- forjada\n', {
      level: 'none',
      authorization: null,
    });
    const v = await verifyCommit(r.root, forged, r.opts);
    expect(v.status).toBe('failed');
    expect(v.authorization?.required).toBe('required');
    expect(check(v, 'authorization')).toBe('fail');
  });

  it('el commit no puede retirar la protección: policy del padre ∪ commit', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 7;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    // El commit forjado añade policy vacía y toca AGENTS.md: la del padre (por defecto) sigue exigiendo aprobación.
    r.write('foker.config.yaml', 'version: 1\npolicy:\n  approval_required:\n    paths: []\n');
    const forged = r.forge(r.note('HEAD'), 'AGENTS.md', '# Reglas\n- sin protección\n', {
      level: 'none',
      authorization: null,
    });
    const v = await verifyCommit(r.root, forged, r.opts);
    expect(v.authorization?.reasons.join()).toMatch(/AGENTS\.md/);
    expect(v.status).toBe('failed');
  });

  it('borrado: requisito undetermined (scope no verificable) → indeterminate', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 8;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    rmSync(join(r.root, 'src/old.ts'));
    const forged = r.forge(r.note('HEAD'), 'src/a.ts', 'export const a = 9;\n', { level: 'none', authorization: null });
    const v = await verifyCommit(r.root, forged, r.opts);
    expect(v.authorization?.required).toBe('undetermined');
    expect(check(v, 'authorization')).toBe('unavailable');
  });

  it('legacy: aprobación L0 declarativa en ruta exigida → indeterminate; modo informativo sin require → misma clasificación', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- l0\n');
    await r.store.approve(t.id, 'cli:humano');
    await r.store.commit(t.id, { message: 'docs: l0' });
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.status).toBe('indeterminate');
    expect(v.assurance).toBe('declarative');
    expect((await verifyCommit(r.root, 'HEAD')).status).toBe('indeterminate');
  });
});

describe('FTIE-6 · verificador: identidad y tiempo (P1-11)', () => {
  it('firma legítima de una identidad revocada después: indeterminate, firma valid, histórico no demostrable', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- rev\n');
    await r.genesis();
    await r.approveL2(t.id);
    await r.store.commit(t.id, { message: 'docs: rev' });
    await r.revoke('approver');
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.status).toBe('indeterminate');
    expect(v.authorization).toMatchObject({
      signature: 'valid',
      identity: 'untrusted',
      historical: 'not_demonstrable',
    });
  });

  it('V3: clave revocada + firma nueva + authorization.at anterior a la revocación → nunca verified', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- v3\n');
    await r.genesis();
    await r.approveL2(t.id);
    await r.store.commit(t.id, { message: 'docs: v3' });
    const legit = r.note('HEAD');
    const auth0 = legit['authorization'] as Record<string, unknown>;
    const stored = JSON.parse(readFileSync(join(r.root, String(auth0['ref'])), 'utf8')) as {
      challenge: Record<string, unknown>;
    };
    await r.revoke('approver');
    const text = '# Reglas\n- v3 forjado\n';
    r.write('AGENTS.md', text);
    git(r.root, 'add', '-A');
    const tree = git(r.root, 'write-tree');
    git(r.root, 'reset', '-q');
    const subject = stored.challenge['subject'] as Record<string, unknown>;
    const challenge = {
      ...stored.challenge,
      nonce: 'f'.repeat(32),
      subject: { ...subject, candidate: { ...(subject['candidate'] as object), tree } },
    };
    const signature = await sign(challenge, key('approver').priv);
    const ref = `.foker/runs/${t.id}/1/authz/forjado.json`;
    writeFileSync(join(r.root, ref), JSON.stringify({ challenge, signature }));
    const forged = r.forge(legit, 'AGENTS.md', text, {
      authorization: {
        ...auth0,
        at: '2026-01-02T00:00:00.000Z',
        ref,
        challenge_digest: challengeDigest(challenge as unknown as AuthzChallenge),
        signature_digest: sha256(signature.trim()),
      },
    });
    const v = await verifyCommit(r.root, forged, r.opts);
    expect(v.status).not.toBe('verified');
    expect(v.authorization?.signature).toBe('valid');
    expect(v.authorization?.identity).toBe('untrusted');
    // Misma firma revocada sobre una ruta que la policy no exige: nunca eleva la assurance a signed.
    const text2 = 'export const a = "v3b";\n';
    r.write('src/a.ts', text2);
    git(r.root, 'add', '-A');
    const tree2 = git(r.root, 'write-tree');
    git(r.root, 'reset', '-q');
    const c2 = {
      ...challenge,
      nonce: 'e'.repeat(32),
      subject: { ...challenge.subject, candidate: { ...(subject['candidate'] as object), tree: tree2 } },
    };
    const sig2 = await sign(c2, key('approver').priv);
    const ref2 = `.foker/runs/${t.id}/1/authz/forjado2.json`;
    writeFileSync(join(r.root, ref2), JSON.stringify({ challenge: c2, signature: sig2 }));
    const forged2 = r.forge(r.note(forged), 'src/a.ts', text2, {
      authorization: {
        ...auth0,
        ref: ref2,
        challenge_digest: challengeDigest(c2 as unknown as AuthzChallenge),
        signature_digest: sha256(sig2.trim()),
      },
    });
    const v2 = await verifyCommit(r.root, forged2, { ...r.opts, minAssurance: 'signed' });
    expect(v2.authorization?.required).toBe('not_required');
    expect(v2.assurance).toBe('declarative');
    expect(v2.status).not.toBe('verified');
  });

  it('identidad desconocida en la attestation → failed', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- unk\n');
    await r.genesis();
    await r.approveL2(t.id);
    await r.store.commit(t.id, { message: 'docs: unk' });
    const legit = r.note('HEAD');
    const auth0 = legit['authorization'] as Record<string, unknown>;
    const { attestation_digest: _d, ...body } = { ...legit, authorization: { ...auth0, identity: 'nadie' } } as Record<
      string,
      unknown
    >;
    execFileSync('git', ['notes', `--ref=${NOTES_REF}`, 'add', '-f', '-F', '-', 'HEAD'], {
      cwd: r.root,
      input: JSON.stringify({ ...body, attestation_digest: canonicalDigest(body) }),
    });
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.status).toBe('failed');
  });

  it('enforced sin registro disponible (otro baseDir/CI): autorización unavailable → indeterminate', async () => {
    const r = await repo();
    const t = await r.task('AGENTS.md', '# Reglas\n- reg\n');
    await r.genesis();
    await r.approveL2(t.id);
    await r.store.commit(t.id, { message: 'docs: reg' });
    rmSync(join(r.root, '.git/foker'), { recursive: true, force: true });
    const v = await verifyCommit(r.root, 'HEAD', r.opts);
    expect(v.status).toBe('indeterminate');
    expect(v.authorization?.identity).toBe('unavailable');
  });
});

describe('FTIE-6 · CLI commit verify: códigos de salida y JSON', () => {
  const cli = builtPath('cli', 'bin.js');
  const run = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [cli, 'commit', 'verify', ...args, '--json'], { cwd, encoding: 'utf8' });
  it('verified → 0; indeterminate → 0 sin --require y 1 con --require; failed → 1; JSON con el contrato nuevo', async () => {
    const r = await repo();
    const t = await r.task('src/a.ts', 'export const a = 10;\n');
    await r.store.commit(t.id, { message: 'feat: a' });
    const ok = run(r.root, '--require');
    expect(ok.status).toBe(0);
    const data = JSON.parse(ok.stdout).data;
    expect(data).toMatchObject({ status: 'verified', assurance: 'declarative' });
    expect(Object.keys(data.authorization).sort()).toEqual(
      ['claimed_level', 'historical', 'identity', 'policy_source', 'reasons', 'required', 'signature'].sort(),
    );
    expect(run(r.root, '--require', '--signed').status).toBe(1);
    rmSync(join(r.root, '.foker/runs', t.id), { recursive: true, force: true });
    expect(run(r.root).status).toBe(0);
    expect(JSON.parse(run(r.root).stdout).data.status).toBe('indeterminate');
    expect(run(r.root, '--require').status).toBe(1);
    r.write('src/a.ts', 'export const a = "fuera";\n');
    git(r.root, 'commit', '-q', '-am', 'fuera de foker');
    expect(run(r.root).status).toBe(0);
    expect(JSON.parse(run(r.root).stdout).data.status).toBe('unattested');
    expect(run(r.root, '--require').status).toBe(1);
  });
});
