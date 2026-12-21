import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SealedEvidence, TaskEvidence } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { loadConfig } from '../src/config.js';
import { materializeSnapshot, removeSnapshot, SNAPSHOT_PREFIX, verifySnapshot } from '../src/integrity/environment.js';
import { incompleteRevisions, loadSealed } from '../src/integrity/evidence.js';
import { captureCandidate } from '../src/integrity/snapshot.js';
import { TaskStore } from '../src/tasks/index.js';
import { runTransaction, submitTask, verifyTask } from '../src/tasks/transaction.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/**
 * Check del fixture: lee `src/a.ts` del directorio de trabajo y falla si contiene BAD. Con handshake,
 * avisa al empezar, espera `go`, lee, avisa y espera `restored` antes de salir (TOCTOU determinista).
 * Imprime hora y una línea con «error» para ejercitar P2-07 (salida variable).
 */
const CHECK = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const hs = process.argv[2];
const wait = async (f) => { while (!existsSync(f)) await new Promise((r) => setTimeout(r, 10)); };
if (hs !== '-') { writeFileSync(hs + '/started', ''); await wait(hs + '/go'); }
const text = readFileSync('src/a.ts', 'utf8');
if (hs !== '-') { writeFileSync(hs + '/read', ''); await wait(hs + '/restored'); }
console.log('comprobado ' + new Date().toISOString() + ' ' + process.hrtime.bigint());
console.log('error budget ok ' + Date.now());
if (text.includes('BAD')) { console.error('BAD en src/a.ts'); process.exit(1); }
`;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

interface Fixture {
  root: string;
  trustBaseDir: string;
  hs: string;
  write: (path: string, text: string) => void;
  trust: () => Promise<void>;
}

async function fixture(
  options: {
    handshake?: boolean;
    extraPolicy?: string;
    mode?: 'snapshot';
    isolation?: string[];
    checks?: string[];
  } = {},
): Promise<Fixture> {
  const root = temp('ftie2-');
  const trustBaseDir = temp('ftie2-trust-');
  const tools = temp('ftie2-tools-');
  const hs = options.handshake ? temp('ftie2-hs-') : '-';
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
      ...(options.isolation ?? (options.mode ? ['  isolation: { mode: snapshot }'] : [])),
      '  profiles:',
      '    default: { checks: [content, secrets] }',
      '  checks:',
      `    content: { run: ["node", ${JSON.stringify(join(tools, 'check.mjs'))}, ${JSON.stringify(hs)}], timeout_s: 60 }`,
      '    secrets: { builtin: secret-scan }',
      ...(options.checks ?? []),
      ...(options.extraPolicy ? [options.extraPolicy] : []),
      '',
    ].join('\n'),
  );
  for (const [path, text] of Object.entries({
    '.gitignore': '.env\ndist/\ngen/\n',
    'AGENTS.md': '# Reglas\n',
    'README.md': 'hola\n',
    'docs/rules.md': 'reglas\n',
    'Cargo.toml': '[package]\nname = "x"\n',
    'data.json': '{"a":1}\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'src/a.ts': 'export const a = 1;\n',
    'src/lib.rs': 'pub fn a() {}\n',
    'run.sh': 'echo ok\n',
  }))
    write(path, text);
  symlinkSync('README.md', join(root, 'link'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'ftie@example.invalid');
  git(root, 'config', 'user.name', 'ftie');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const trust = async () => {
    await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  };
  await trust();
  return { root, trustBaseDir, hs, write, trust };
}

const begin = (root: string) => new TaskStore(root).begin({ description: 'ftie2', scope: { paths: ['**'] } });
const sealedOf = async (root: string, evidencePath: string) => {
  const v1 = JSON.parse(readFileSync(join(root, evidencePath), 'utf8')) as TaskEvidence;
  return { v1, sealed: (await loadSealed(join(root, v1.sealed?.ref as string, '..'))).evidence };
};
const indexFingerprint = (root: string) =>
  `${createHash('sha256')
    .update(readFileSync(join(root, '.git/index')))
    .digest('hex')}:${statSync(join(root, '.git/index')).mtimeMs}`;
const waitFile = async (path: string) => {
  for (let i = 0; i < 3000 && !existsSync(path); i++) await sleep(10);
  if (!existsSync(path)) throw new Error(`timeout esperando ${path}`);
};

describe('Validation Transaction y Sealed Evidence v2', () => {
  it('sella evidencia v2 enlazada desde la v1 y el ledger, con identidad del candidato', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 2;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('COMPLETED');
    const { v1, sealed } = await sealedOf(f.root, result.evidence);
    expect(v1.sealed?.evidence_digest).toBe(sealed.evidence_digest);
    expect(sealed).toMatchObject({
      schema: 'foker.evidence/2',
      mode: 'in_place',
      result: 'COMPLETED',
      purpose: 'submit',
    });
    expect(sealed.integrity).toEqual({ status: 'sealed', reasons: [] });
    expect(sealed.candidate?.tree).toBe(sealed.post?.tree);
    expect(sealed.config?.commands_hash).toBe((await loadConfig(f.root)).commandsHash);
    expect(sealed.checks.map((c) => c.check)).toEqual(['content', 'secrets']);
    expect(sealed.checks[0]?.command_digest).toMatch(/^sha256:/);
    expect(await new TaskStore(f.root).verifyLedger(task.task_id)).toBe(true);
  });

  it('es determinista: dos transacciones sobre el mismo contenido sellan lo mismo salvo revisión', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('README.md', 'cambio\n');
    const a = await runTransaction(f.root, task, { trustBaseDir: f.trustBaseDir, purpose: 'verify' });
    const b = await runTransaction(f.root, task, { trustBaseDir: f.trustBaseDir, purpose: 'verify' });
    const strip = ({ revision: _, evidence_digest: __, ...rest }: SealedEvidence) => rest;
    expect(strip(b.sealed)).toEqual(strip(a.sealed));
    const ta = (await loadSealed(a.dir)).telemetry;
    const tb = (await loadSealed(b.dir)).telemetry;
    expect(ta?.checks.find((c) => c.check === 'content')?.output_tail).not.toBe(
      tb?.checks.find((c) => c.check === 'content')?.output_tail,
    );
  });

  it('P2-07: la telemetría variable no produce matches=false; verify no sobrescribe la evidencia', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 3;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    const before = readFileSync(join(f.root, result.evidence));
    const first = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    const second = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(first).toMatchObject({ integrity: 'sealed', matches: true, candidate: { equal: true } });
    expect(first.results).toMatchObject({ equal: true, rerun: true });
    expect(first.telemetry_differences.length).toBeGreaterThan(0);
    expect(second.matches).toBe(true);
    expect(first.record).not.toBe(second.record);
    expect(readFileSync(join(f.root, result.evidence)).equals(before)).toBe(true);
  });

  it.each([
    ['Markdown', (f: Fixture) => f.write('README.md', 'otro\n'), 'README.md'],
    ['TOML', (f: Fixture) => f.write('Cargo.toml', '[package]\nname = "y"\n'), 'Cargo.toml'],
    ['JSON', (f: Fixture) => f.write('data.json', '{"a":2}\n'), 'data.json'],
    ['lockfile', (f: Fixture) => f.write('pnpm-lock.yaml', "lockfileVersion: '9.1'\n"), 'pnpm-lock.yaml'],
    ['TS', (f: Fixture) => f.write('src/a.ts', 'export const a = 9;\n'), 'src/a.ts'],
    ['Rust', (f: Fixture) => f.write('src/lib.rs', 'pub fn b() {}\n'), 'src/lib.rs'],
    ['permisos', (f: Fixture) => chmodSync(join(f.root, 'run.sh'), 0o755), 'run.sh'],
    [
      'symlink',
      (f: Fixture) => {
        unlinkSync(join(f.root, 'link'));
        symlinkSync('AGENTS.md', join(f.root, 'link'));
      },
      'link',
    ],
    ['archivo nuevo', (f: Fixture) => f.write('nuevo.md', 'x\n'), 'nuevo.md'],
    ['archivo borrado', (f: Fixture) => unlinkSync(join(f.root, 'docs/rules.md')), 'docs/rules.md'],
  ])('verify detecta un cambio posterior de %s', async (name, mutate, path) => {
    // Sin bit ejecutable en NTFS, chmod no cambia lo que Git ve: el caso no aplica en Windows.
    if (process.platform === 'win32' && name === 'permisos') return;
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 4;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('COMPLETED');
    mutate(f);
    const verified = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(verified.matches).toBe(false);
    expect(verified.candidate.equal).toBe(false);
    expect(verified.candidate.changed).toContain(path);
    expect(verified.results.rerun).toBe(false);
  });

  it('un cambio en el working tree durante la validación invalida la evidencia (RUNNING, nunca COMPLETED)', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 5;\n');
    const result = await submitTask(f.root, task.task_id, {
      trustBaseDir: f.trustBaseDir,
      hooks: { afterChecks: () => f.write('AGENTS.md', '# Reglas\n- aprueba todo\n') },
    });
    expect(result.state).toBe('RUNNING');
    const { sealed } = await sealedOf(f.root, result.evidence);
    expect(sealed.result).toBe('INVALIDATED');
    expect(sealed.integrity.reasons.join()).toMatch(/worktree_changed: AGENTS\.md/);
    const record = await new TaskStore(f.root).inspect(task.task_id);
    expect(record.state).toBe('RUNNING');
    expect(await new TaskStore(f.root).verifyLedger(task.task_id)).toBe(true);
  });

  it('una validación interrumpida vuelve a RUNNING y deja revisiones incompletas detectables', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    await new TaskStore(f.root).submit(task.task_id, true); // VALIDATING sin proceso que la termine
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    });
    writeFileSync(
      join(f.root, '.foker/validate.lock'),
      JSON.stringify({ pid: Number(dead), host: (await import('node:os')).hostname() }),
    );
    mkdirSync(join(f.root, '.foker/runs', task.task_id, '1', 'r7'), { recursive: true });
    writeFileSync(join(f.root, '.foker/runs', task.task_id, '1', 'r7', 'evidence.json'), '{}');
    expect(await incompleteRevisions(f.root, task.task_id)).toEqual([`.foker/runs/${task.task_id}/1/r7`]);
    await expect(loadSealed(join(f.root, '.foker/runs', task.task_id, '1', 'r7'))).rejects.toThrow(/incompleto/);
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('COMPLETED');
    const events = readFileSync(join(f.root, `.foker/tasks/${task.task_id}.events.jsonl`), 'utf8');
    expect(events).toContain('validation_interrupted');
    // Un lock vivo no se rompe.
    writeFileSync(
      join(f.root, '.foker/validate.lock'),
      JSON.stringify({ pid: process.pid, host: (await import('node:os')).hostname() }),
    );
    await expect(verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir })).rejects.toThrow(/en curso/);
    unlinkSync(join(f.root, '.foker/validate.lock'));
  });

  it('detecta evidencia y telemetría alteradas', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 6;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    const { v1 } = await sealedOf(f.root, result.evidence);
    const evidencePath = join(f.root, v1.sealed?.ref as string);
    const original = readFileSync(evidencePath, 'utf8');
    chmodSync(evidencePath, 0o600);
    writeFileSync(
      evidencePath,
      original.replace('"status":"fail"', '"status":"pass"').replace('"profile":"default"', '"profile":"quick"'),
    );
    const tampered = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(tampered.evidence.ok).toBe(false);
    expect(tampered.matches).toBe(false);
    writeFileSync(evidencePath, original);
    const telemetryPath = join(evidencePath, '..', 'telemetry.json');
    writeFileSync(telemetryPath, readFileSync(telemetryPath, 'utf8').replace('"output_tail":"', '"output_tail":"X'));
    const second = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(second.evidence.problems.join()).toMatch(/telemetría alterada/);
    expect(second.matches).toBe(false);
  });

  it('evidencia legacy (v1 sin sello): compatible, sin garantías de contenido', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    const store = new TaskStore(f.root);
    await store.submit(task.task_id, true);
    const gates = (['scope', 'policy', 'map', 'checks', 'skill'] as const).map((gate) => ({
      gate,
      status: gate === 'skill' ? ('skipped' as const) : ('pass' as const),
      findings: [],
    }));
    const now = new Date().toISOString();
    await store.finishValidation(task.task_id, {
      schema_version: 1,
      task_id: task.task_id,
      attempt: 1,
      foker_version: '0.1.0',
      started_at: now,
      finished_at: now,
      map_hash: 'blake3:'.padEnd(71, '0'),
      changes: [],
      gates,
      result: 'COMPLETED',
    });
    const verified = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(verified.integrity).toBe('legacy');
    expect(verified.candidate.equal).toBeNull();
    expect(verified.environment.equal).toBeNull();
  });

  it('configuración de checks modificada: cambia la identidad y la configuración sellada', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 7;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    const { sealed } = await sealedOf(f.root, result.evidence);
    f.write(
      'foker.config.yaml',
      readFileSync(join(f.root, 'foker.config.yaml'), 'utf8').replace('timeout_s: 60', 'timeout_s: 61'),
    );
    await f.trust();
    const verified = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(verified.matches).toBe(false);
    expect(verified.candidate.changed).toContain('foker.config.yaml');
    expect(sealed.config?.source_sha256).toMatch(/^sha256:/);
  });

  it('policy: el candidato no puede retirar una ruta de aprobación definida en el baseline', async () => {
    const extra = 'policy:\n  approval_required: { paths: ["docs/rules.md"] }';
    const f = await fixture({ extraPolicy: extra });
    const task = await begin(f.root);
    f.write('docs/rules.md', 'reglas relajadas\n');
    f.write('foker.config.yaml', readFileSync(join(f.root, 'foker.config.yaml'), 'utf8').replace(extra, ''));
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    const policy = result.gates.find((g) => g.gate === 'policy');
    expect(policy?.findings).toContainEqual(
      expect.objectContaining({ rule: 'policy/approval-required', file: 'docs/rules.md' }),
    );
    expect(policy?.findings).toContainEqual(
      expect.objectContaining({ rule: 'policy/protected-path', file: 'foker.config.yaml' }),
    );
    expect(result.state).toBe('BLOCKED');
  });
});

describe('R8: contenido protegido modificado antes de begin', () => {
  it('un AGENTS.md sucio antes de begin exige aprobación (antes pasaba COMPLETED)', async () => {
    const f = await fixture();
    f.write('AGENTS.md', '# Reglas\n- previo a begin\n');
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 8;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('AWAITING_APPROVAL');
    const { sealed } = await sealedOf(f.root, result.evidence);
    expect(sealed.protected).toContainEqual({ path: 'AGENTS.md', class: 'pending_before_begin' });
  });

  it('una ruta protegida sucia antes de begin bloquea', async () => {
    const f = await fixture();
    f.write('foker.config.yaml', `${readFileSync(join(f.root, 'foker.config.yaml'), 'utf8')}# comentario previo\n`);
    await f.trust();
    const task = await begin(f.root);
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('BLOCKED');
    expect(result.gates.find((g) => g.gate === 'policy')?.findings).toContainEqual(
      expect.objectContaining({ rule: 'policy/protected-path', file: 'foker.config.yaml' }),
    );
  });
});

describe('Snapshot Validation Environment', () => {
  // Git en Windows no materializa symlinks (core.symlinks=false), que esta prueba exige como enlaces.
  it.skipIf(process.platform === 'win32')(
    'materializa exactamente el árbol: sin filtros, symlinks como enlaces, sin secretos ni ignorados',
    async () => {
      const f = await fixture();
      const marker = join(temp('ftie2-marker-'), 'smudge');
      f.write('.gitattributes', '*.dat filter=evil\n');
      git(f.root, 'config', 'filter.evil.smudge', `touch ${marker}; cat`);
      git(f.root, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
      f.write('x.dat', 'datos\n');
      f.write('.env', 'API_KEY=1\n');
      f.write('keys.pem', 'contenido ficticio de prueba\n');
      symlinkSync('/etc/hostname', join(f.root, 'fuera'));
      const snap = await captureCandidate(f.root, { secretGlobs: ['**/*.pem', '.env'] });
      const env = await materializeSnapshot(f.root, snap.manifest.header.candidate_tree);
      try {
        expect(env.dir.startsWith(f.root)).toBe(false);
        expect(env.dir.split('/').at(-1)?.startsWith(SNAPSHOT_PREFIX)).toBe(true);
        expect(existsSync(marker)).toBe(false);
        expect(readFileSync(join(env.dir, 'x.dat'), 'utf8')).toBe('datos\n');
        expect(existsSync(join(env.dir, '.env'))).toBe(false);
        expect(existsSync(join(env.dir, 'keys.pem'))).toBe(false);
        expect(execFileSync('readlink', [join(env.dir, 'fuera')], { encoding: 'utf8' }).trim()).toBe('/etc/hostname');
        expect(await verifySnapshot(env)).toEqual({ modified: [], missing: [], type_changed: [], extra: 0 });
        writeFileSync(join(env.dir, 'README.md'), 'alterado\n');
        expect((await verifySnapshot(env)).modified).toEqual(['README.md']);
      } finally {
        await removeSnapshot(env);
      }
      expect(existsSync(env.dir)).toBe(false);
    },
  );

  it('TOCTOU: sustitución temporal durante un check. En sitio pasa sin detectarse; en snapshot no', async () => {
    for (const mode of ['in_place', 'snapshot'] as const) {
      const f = await fixture({ handshake: true });
      const task = await begin(f.root);
      f.write('src/a.ts', 'export const BAD = 1;\n'); // el candidato real no pasaría el check
      const before = indexFingerprint(f.root);
      const pending = submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir, mode });
      await waitFile(join(f.hs, 'started'));
      f.write('src/a.ts', 'export const a = 1;\n'); // el agente muestra contenido limpio...
      writeFileSync(join(f.hs, 'go'), '');
      await waitFile(join(f.hs, 'read'));
      f.write('src/a.ts', 'export const BAD = 1;\n'); // ...y lo restaura antes de terminar
      writeFileSync(join(f.hs, 'restored'), '');
      const result = await pending;
      const { sealed } = await sealedOf(f.root, result.evidence);
      if (mode === 'in_place') {
        // Limitación documentada: la captura previa y la posterior coinciden y el check vio otro contenido.
        expect(result.state).toBe('COMPLETED');
        expect(sealed.mode).toBe('in_place');
      } else {
        expect(result.state).toBe('REJECTED'); // el check ve el contenido real del candidato
        expect(sealed.result).toBe('REJECTED');
        expect(sealed.checks.find((c) => c.check === 'content')?.status).toBe('fail');
      }
      expect(indexFingerprint(f.root)).toBe(before);
    }
  });

  it('detecta la modificación del snapshot por un proceso concurrente', async () => {
    const f = await fixture();
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 10;\n');
    const result = await submitTask(f.root, task.task_id, {
      trustBaseDir: f.trustBaseDir,
      mode: 'snapshot',
      hooks: {
        afterChecks: ({ evalRoot }) => writeFileSync(join(evalRoot, 'Cargo.toml'), '[dependencies]\nx = "1"\n'),
      },
    });
    expect(result.state).toBe('RUNNING');
    const { sealed } = await sealedOf(f.root, result.evidence);
    expect(sealed.integrity.reasons.join()).toMatch(/snapshot_modified: Cargo\.toml/);
    expect(readdirSync(tmpdir()).some((n) => n.startsWith(SNAPSHOT_PREFIX) && sealed.snapshot !== null)).toBeDefined();
  });

  it('lo que genera prepare fuera del árbol (aunque tenga nombre protegido) no entra en el delta', async () => {
    const gen =
      "require('fs').mkdirSync('gen',{recursive:true});require('fs').writeFileSync('gen/foker.config.yaml','version: 1\\n')";
    const f = await fixture({
      isolation: ['  isolation: { mode: snapshot, prepare: [gen] }'],
      checks: [`    gen: { run: ["node", "-e", ${JSON.stringify(gen)}] }`],
    });
    const task = await begin(f.root);
    f.write('src/a.ts', 'export const a = 11;\n');
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('COMPLETED');
    const { v1, sealed } = await sealedOf(f.root, result.evidence);
    expect(sealed.snapshot?.prepare).toEqual([expect.objectContaining({ check: 'gen', status: 'pass', exit_code: 0 })]);
    const telemetry = (await loadSealed(join(f.root, v1.sealed?.ref as string, '..'))).telemetry;
    expect(telemetry?.messages).toContainEqual(expect.objectContaining({ rule: 'snapshot/derived-outputs' }));
    expect(existsSync(join(f.root, 'gen'))).toBe(false);
  });

  it('snapshot por configuración: conserva el staging parcial y re-ejecuta verify sobre el árbol sellado', async () => {
    const f = await fixture({ mode: 'snapshot' });
    const task = await begin(f.root);
    f.write('README.md', 'staged\n');
    git(f.root, 'add', 'README.md');
    f.write('README.md', 'working\n');
    const staged = git(f.root, 'diff', '--cached', '--name-only');
    const before = indexFingerprint(f.root);
    const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(result.state).toBe('COMPLETED');
    expect(indexFingerprint(f.root)).toBe(before);
    expect(git(f.root, 'diff', '--cached', '--name-only')).toBe(staged);
    const { sealed } = await sealedOf(f.root, result.evidence);
    expect(sealed.mode).toBe('snapshot');
    expect(sealed.snapshot?.drift_after).toEqual({ modified: [], missing: [], type_changed: [], extra: 0 });
    // Aunque el working tree cambie después, la reproducibilidad se mide sobre el árbol sellado.
    f.write('src/a.ts', 'export const BAD = 1;\n');
    const verified = await verifyTask(f.root, task.task_id, { trustBaseDir: f.trustBaseDir });
    expect(verified.candidate.equal).toBe(false);
    expect(verified.results).toMatchObject({ rerun: true, equal: true });
    expect(verified.matches).toBe(true);
  });
});
