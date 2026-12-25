/**
 * Issues #19 and #20 (ADR-054) · CLI behaviour of `--tasks`, `--resume`, task actions and `requirements init`.
 * Real git repos in temp dirs, no network, no model calls; secrets are synthetic.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gatherRequirements, TaskStore } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asPerson } from '../../autofoker/test/person.js';
import { type IO, main } from '../src/main.js';

interface Out {
  ok: boolean;
  exit_code: number;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
  data: Record<string, any>;
  warnings?: { message: string }[];
}

let root: string;
let trustDir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const foker = (...argv: string[]) => fokerWith({}, ...argv);
/** The person at a terminal, who answers yes. */
const person = (...argv: string[]) => asPerson(() => fokerWith({ isTTY: true, confirm: async () => true }, ...argv));

async function fokerWith(terminal: Partial<IO>, ...argv: string[]): Promise<{ code: number; out: Out; raw: string }> {
  const chunks: string[] = [];
  const io: IO = {
    stdout: (t) => chunks.push(t),
    stderr: () => {},
    isTTY: false,
    prompt: async () => '',
    confirm: async () => false,
    trustBaseDir: trustDir,
    ...terminal,
  };
  const code = await main([...argv, '--json', '--cwd', root], {}, io);
  const raw = chunks.join('');
  return { code, out: JSON.parse(raw) as Out, raw };
}
const ckFiles = () =>
  existsSync(join(root, '.foker/autofoker/checkpoints')) ? readdirSync(join(root, '.foker/autofoker/checkpoints')) : [];
const ready = (r: { out: Out }) =>
  (r.out.data['next']?.ready ?? r.out.data['ready'] ?? []).map((i: { id: string }) => i.id);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-cli-continuity-'));
  trustDir = mkdtempSync(join(tmpdir(), 'foker-cli-trust-'));
  write('package.json', JSON.stringify({ name: 'demo-app', private: true }));
  write(
    'foker.config.yaml',
    'version: 1\nintegrations:\n  language: en\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  write('.gitignore', '.foker/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(trustDir, { recursive: true, force: true });
});

describe('--tasks', () => {
  it('S01 new project: tasks become a backlog, a checkpoint is written, next lists ready work', async () => {
    const r = await foker('autofoker', '--tasks', 'Crear autenticación, dashboard y pruebas', '--scope', 'src/**');
    expect(r.code).toBe(0);
    expect(r.out.data['added'].map((a: { id: string }) => a.id)).toEqual(['U01', 'U02', 'U03']);
    expect(r.out.data['added'][2].deps).toEqual(['U01', 'U02']); // tests after features
    expect(ckFiles()).toHaveLength(1);
    expect(ready(r)).toEqual(['U01']); // same scope: serialized
    const again = await foker('autofoker', '--tasks', 'crear Autenticacion');
    expect(again.code).toBe(0);
    expect(again.out.data['skipped']).toEqual([expect.objectContaining({ reason: 'duplicate', duplicate_of: 'U01' })]);
  });

  it('keeps a compound title whole, warns and suggests --preview', async () => {
    const r = await foker('autofoker', '--tasks', 'Implementar descuentos e impuestos', '--scope', 'src/**');
    expect(r.out.data['added']).toHaveLength(1);
    expect(r.out.data['added'][0].title).toBe('Implementar descuentos e impuestos');
    expect((r.out.warnings ?? []).map((w) => w.message).join(' ')).toMatch(/--preview/);
    expect(
      (await foker('autofoker', '--tasks', 'Crear login, dashboard y reportes', '--scope', 'src/**')).out.warnings,
    ).toEqual(expect.not.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/--preview/) })]));
  });

  it('--preview writes nothing, round-trips through --tasks-file and ignores another live session', async () => {
    const state = join(root, '.foker/autofoker/state.json');
    expect(existsSync(state)).toBe(false);
    const p = await foker(
      'autofoker',
      '--tasks',
      'Crear "a y b", perfil; Implementar descuentos e impuestos',
      '--preview',
    );
    expect(p.code).toBe(0);
    expect(p.out.data['tasks']).toEqual([
      { title: 'Crear "a y b"' },
      { title: 'Crear perfil' },
      { title: 'Implementar descuentos e impuestos', ambiguous: 'conjunction' },
    ]);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(root, '.foker/autofoker'))).toBe(false);
    expect(p.out.data['yaml']).toMatch(/^ *# ambiguous: kept whole.*\n *- title: Implementar descuentos e impuestos/m);
    write('edited.yaml', p.out.data['yaml']);
    const added = await foker('autofoker', '--tasks-file', 'edited.yaml', '--scope', 'src/**');
    expect(added.out.data['added'].map((a: { title: string }) => a.title)).toEqual([
      'Crear "a y b"',
      'Crear perfil',
      'Implementar descuentos e impuestos',
    ]);
    // Another session holds the lease: preview still works and leaves the state byte-identical.
    await foker('autofoker', '--resume', '--host', 'claude-code');
    const before = readFileSync(state, 'utf8');
    const again = await foker('autofoker', '--tasks', 'Build api and web', '--preview', '--host', 'codex');
    expect(again.code).toBe(0);
    expect(again.out.data['tasks']).toEqual([{ title: 'Build api and web', ambiguous: 'conjunction' }]);
    expect(readFileSync(state, 'utf8')).toBe(before);
  });

  it('--preview is exclusive: an action or another mode is rejected before any state access', async () => {
    await foker('autofoker', '--tasks', 'Build api', '--scope', 'api/**');
    const state = join(root, '.foker/autofoker/state.json');
    const before = readFileSync(state, 'utf8');
    const claim = await foker('autofoker', 'claim', 'U01', '--tasks', 'Build web', '--preview');
    expect(claim.code).not.toBe(0);
    expect(claim.raw).toMatch(/--preview only accepts/);
    const resume = await foker('autofoker', '--resume', '--tasks', 'Build web', '--preview');
    expect(resume.code).not.toBe(0);
    expect((await foker('autofoker', '--plan', '--tasks', 'Build web', '--preview')).code).not.toBe(0);
    expect(readFileSync(state, 'utf8')).toBe(before);
  });

  it('--preview of a --tasks-file lists its tasks and --preview alone is rejected', async () => {
    write('t.yaml', '- {title: Build api, scope: [api/**]}\n');
    const p = await foker('autofoker', '--tasks-file', 't.yaml', '--preview');
    expect(p.out.data['tasks']).toEqual([{ title: 'Build api' }]);
    expect(p.out.data['yaml']).toContain('api/**');
    expect(existsSync(join(root, '.foker/autofoker'))).toBe(false);
    expect((await foker('autofoker', '--preview')).code).not.toBe(0);
  });

  it('S03 without REQUIREMENTS.md --plan asks grouped questions with alternatives; --tasks works anyway', async () => {
    const plan = await foker('autofoker', '--plan');
    expect(plan.code).toBe(6);
    expect(plan.out.data['needs_answers']).toBe(true);
    expect(plan.out.data['ask'].map((g: { group: string }) => g.group)).toEqual(
      expect.arrayContaining(['goal', 'technology', 'scope']),
    );
    expect(plan.out.data['alternatives'].join(' ')).toContain('--tasks');
    expect(existsSync(join(root, 'foker/project/PROJECT.md'))).toBe(false);
    expect((await foker('autofoker', '--tasks', 'Build login page', '--scope', 'src/**')).code).toBe(0);
  });

  it('S06 monorepo: the default scope is one glob per recognized workspace module', async () => {
    write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
    write('package.json', JSON.stringify({ name: 'mono', private: true, packageManager: 'pnpm@9.0.0' }));
    write('packages/api/src/index.ts', 'export const api = 1;\n');
    write('packages/web/src/index.ts', 'export const web = 1;\n');
    git('add', '-A');
    git('commit', '-qm', 'mono');
    const analyze = await foker('autofoker', '--analyze');
    expect(analyze.out.data['workspaces']).toEqual([expect.objectContaining({ tool: 'pnpm' })]);
    const r = await foker('autofoker', '--tasks', 'Build billing');
    expect(r.code).toBe(0);
    const state = JSON.parse(readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8')) as {
      items: { scope: string[] }[];
    };
    expect(state.items[0]?.scope).toEqual(expect.arrayContaining(['packages/api/**', 'packages/web/**']));
  });

  it('--analyze human output names node-test as configured and not verified', async () => {
    write('package.json', JSON.stringify({ name: 'demo-app', private: true, scripts: { test: 'node --test' } }));
    write('test/cart.test.js', "import test from 'node:test';\n");
    git('add', '-A');
    git('commit', '-qm', 'node test');
    const chunks: string[] = [];
    const io: IO = {
      stdout: (t) => chunks.push(t),
      stderr: () => {},
      isTTY: false,
      prompt: async () => '',
      confirm: async () => false,
      trustBaseDir: trustDir,
    };
    expect(await main(['autofoker', '--analyze', '--cwd', root], {}, io)).toBe(0);
    expect(chunks.join('')).toMatch(
      /(Tests|Pruebas): node-test \((configured|configurado): test\) \((not verified|sin verificar)\)/,
    );
  });

  it('S07/S08 --tasks-file: disjoint scopes are both ready; deps by title are honoured; S09 a cycle writes nothing', async () => {
    write(
      'tasks.yaml',
      [
        'tasks:',
        '  - {title: Build api, scope: [api/**]}',
        '  - {title: Build web, scope: [web/**]}',
        '  - {title: Verify api, scope: [api/**], deps: [Build api]}',
      ].join('\n'),
    );
    const r = await foker('autofoker', '--tasks-file', 'tasks.yaml');
    expect(r.code).toBe(0);
    expect(ready(r)).toEqual(['U01', 'U02']);
    expect(r.out.data['added'][2].deps).toEqual(['U01']);
    expect(ready(await foker('autofoker', 'next'))).toEqual(['U01', 'U02']);

    const fresh = mkdtempSync(join(tmpdir(), 'foker-cli-cycle-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: fresh });
      writeFileSync(join(fresh, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: en\n');
      writeFileSync(join(fresh, 'cycle.yaml'), '- {title: Alpha, deps: [Beta]}\n- {title: Beta, deps: [Alpha]}\n');
      const chunks: string[] = [];
      const io: IO = { stdout: (t) => chunks.push(t), stderr: () => {}, isTTY: false };
      const code = await main(
        ['autofoker', '--tasks-file', 'cycle.yaml', '--scope', 'src/**', '--json', '--cwd', fresh],
        {},
        io,
      );
      expect(code).not.toBe(0);
      expect(chunks.join('')).toMatch(/cycle/i);
      expect(existsSync(join(fresh, '.foker/autofoker/state.json'))).toBe(false);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('S25 execution.mode single: next hands out one task at a time', async () => {
    write('tasks.yaml', '- {title: Build api, scope: [api/**]}\n- {title: Build web, scope: [web/**]}\n');
    expect(ready(await foker('autofoker', '--tasks-file', 'tasks.yaml'))).toEqual(['U01', 'U02']);
    write('foker/config/models.yaml', 'schema_version: 1\nexecution:\n  mode: single\n');
    expect(ready(await foker('autofoker', 'next'))).toEqual(['U01']);
  });
});

describe('task actions', () => {
  beforeEach(async () => {
    write('tasks.yaml', '- {title: Build api, scope: [api/**]}\n- {title: Build web, scope: [web/**]}\n');
    await foker('autofoker', '--tasks-file', 'tasks.yaml');
  });

  it('S10/S11 pause and unpause an item; a run-level pause checkpoint survives retention', async () => {
    expect((await foker('autofoker', 'pause', 'U01')).out.data['status']).toBe('paused');
    expect(ready(await foker('autofoker', 'next'))).toEqual(['U02']);
    const script = await foker('autofoker', 'unpause', 'U01');
    expect(script.code).toBe(6);
    expect(script.out.data).toMatchObject({ unpaused: false, needs: 'person' });
    expect((await person('autofoker', 'unpause', 'U01')).out.data['status']).toBe('pending');
    write('foker/config/models.yaml', 'schema_version: 1\ncheckpoints:\n  retain: 2\n');
    const paused = await foker('autofoker', 'pause', '--note', 'lunch');
    expect(paused.out.data['paused']).toBe(true);
    for (let i = 0; i < 4; i++) await foker('autofoker', 'checkpoint');
    const list = await foker('autofoker', 'checkpoints');
    const reasons = list.out.data['checkpoints'].map((c: { reason: string }) => c.reason);
    expect(reasons).toContain('pause');
    expect(reasons.filter((x: string) => x !== 'pause')).toHaveLength(2);
  });

  it('cancel removes the item from next and records the change in a checkpoint', async () => {
    const r = await foker('autofoker', 'cancel', 'U01');
    expect(r.out.data['status']).toBe('cancelled');
    expect(ready(await foker('autofoker', 'next'))).toEqual(['U02']);
    const latest = (await foker('autofoker', 'checkpoints')).out.data['checkpoints'][0];
    expect(latest.reason).toBe('state.changed'); // the earlier before.operation checkpoint was identical: deduplicated
  });

  it('decide records a decision that the next checkpoint references; unknown actions fail', async () => {
    const d = await foker('autofoker', 'decide', 'Use SQLite', '--refs', 'src/db.ts');
    expect(d.out.data['id']).toBe('DEC-001');
    const { out } = await foker('autofoker', 'checkpoint');
    expect(out.data['checkpoint'].decisions).toEqual(['DEC-001']);
    expect((await foker('autofoker', 'nope')).code).not.toBe(0);
  });
});

describe('--resume', () => {
  it('S22 demo: claim as claude-code, resume as codex continues the same task', async () => {
    await foker('autofoker', '--tasks', 'Build api', '--scope', 'api/**', '--host', 'claude-code');
    const claim = await foker('autofoker', 'claim', 'U01', '--host', 'claude-code');
    expect(claim.code).toBe(0);
    const taskId = claim.out.data['task_id'] as string;
    const resumed = await foker('autofoker', '--resume', '--host', 'codex');
    expect(resumed.code).toBe(0);
    expect(resumed.out.data['resumed']).toBe(true);
    expect(resumed.out.data['report'].in_flight).toEqual([{ id: 'U01', task_id: taskId }]);
    expect(resumed.out.data['next_action']).toContain('Continue U01');
    expect(resumed.out.data['handoff'].tokens).toBeLessThanOrEqual(1500);
    expect(readFileSync(join(root, '.foker/autofoker/handoff.md'), 'utf8')).toContain('Continue U01');
    const latest = (await foker('autofoker', 'checkpoints')).out.data['checkpoints'][0];
    expect(latest).toMatchObject({ reason: 'resume', host: 'codex' });
  }, 60_000);

  it('S15 branch change: exit 6, no checkpoint written, the checkpoint is kept; --accept-changes resumes', async () => {
    await foker('autofoker', '--tasks', 'Build api', '--scope', 'api/**');
    const count = ckFiles().length;
    git('checkout', '-q', '-b', 'other');
    const blocked = await foker('autofoker', '--resume', '--host', 'codex');
    expect(blocked.code).toBe(6);
    expect(blocked.out.data['resumed']).toBe(false);
    expect(blocked.out.data['report'].decisions_needed[0]).toMatch(/Branch changed/);
    expect(ckFiles()).toHaveLength(count);
    expect(existsSync(join(root, '.foker/autofoker/handoff.md'))).toBe(false);
    expect((await foker('autofoker', 'continuity')).code).toBe(6);
    const ok = await foker('autofoker', '--resume', '--host', 'codex', '--accept-changes');
    expect(ok.code).toBe(0);
    expect(ckFiles()).toHaveLength(count + 1);
  });

  it('S21 another live session needs --takeover', async () => {
    await foker('autofoker', '--tasks', 'Build api', '--scope', 'api/**', '--host', 'claude-code');
    const first = await foker('autofoker', '--resume', '--host', 'claude-code');
    expect(first.code).toBe(0);
    const denied = await foker('autofoker', '--resume', '--host', 'codex');
    expect(denied.code).toBe(6);
    expect(denied.out.data['report'].decisions_needed.join(' ')).toMatch(/--takeover/);
    const allowed = await foker('autofoker', '--resume', '--host', 'codex', '--takeover');
    expect(allowed.code).toBe(0);
  });

  it('S12/S13 truncated and tampered checkpoint files are reported as ignored; resume uses the latest valid one', async () => {
    await foker('autofoker', '--tasks', 'Build api', '--scope', 'api/**');
    const dir = join(root, '.foker/autofoker/checkpoints');
    const [name] = ckFiles();
    const text = readFileSync(join(dir, name as string), 'utf8');
    const id = (JSON.parse(text) as { id: string }).id;
    writeFileSync(join(dir, `000002-${id.replace(/.$/, '1')}.json`), text.slice(0, 80));
    writeFileSync(join(dir, `000003-${id.replace(/.$/, '2')}.json`), 'not json');
    const r = await foker('autofoker', '--resume', '--host', 'codex');
    expect(r.code).toBe(0);
    expect(r.out.data['report'].ignored_checkpoints).toHaveLength(2);
    expect(r.out.warnings?.map((w) => w.message).join(' ')).toContain('Checkpoint ignored');
    expect(r.out.data['report'].checkpoint.id).toBe(id);
  });

  it('S27 secrets from a task description and .env never appear in the handoff, report or checkpoints', async () => {
    const key = `sk-${'aB3dE5gH7j'.repeat(5).slice(0, 48)}`;
    write('.env', `KEY=${key}\n`);
    write('tasks.yaml', `- {title: Build api, scope: [api/**], description: "call with ${key}"}\n`);
    await foker('autofoker', '--tasks-file', 'tasks.yaml');
    const r = await foker('autofoker', '--resume', '--host', 'codex');
    expect(JSON.stringify(r.out.data['handoff'])).not.toContain(key);
    expect(JSON.stringify(r.out.data['report'])).not.toContain(key);
    for (const f of ckFiles())
      expect(readFileSync(join(root, '.foker/autofoker/checkpoints', f), 'utf8')).not.toContain(key);
    expect(readFileSync(join(root, '.foker/autofoker/handoff.md'), 'utf8')).not.toContain(key);
  });

  it('without a run, --resume falls through to the normal flow (no crash)', async () => {
    const r = await foker('autofoker', '--resume');
    expect(r.code).toBe(6); // needs answers, non-interactive
    expect(r.out.data['needs_answers']).toBe(true);
  });
});

describe('requirements init', () => {
  it('S04 writes REQUIREMENTS.md, --lang es writes REQUERIMIENTOS.md, never overwrites without --force', async () => {
    const en = await foker('requirements', 'init');
    expect(en.out.data).toMatchObject({ written: true, file: 'REQUIREMENTS.md' });
    expect(readFileSync(join(root, 'REQUIREMENTS.md'), 'utf8')).toContain('## Acceptance criteria');
    write('REQUIREMENTS.md', 'custom\n');
    const refused = await foker('requirements', 'init');
    expect(refused.out.data).toMatchObject({ written: false, existing: ['REQUIREMENTS.md'] });
    expect(readFileSync(join(root, 'REQUIREMENTS.md'), 'utf8')).toBe('custom\n');
    expect((await foker('requirements', 'init', '--lang', 'es')).out.data['written']).toBe(false); // other name exists
    rmSync(join(root, 'REQUIREMENTS.md'));
    const es = await foker('requirements', 'init', '--lang', 'es');
    expect(es.out.data).toMatchObject({ written: true, file: 'REQUERIMIENTOS.md' });
    expect(existsSync(join(root, 'REQUIREMENTS.md'))).toBe(false);
    const body = await gatherRequirements(root, 'Objetivo funcionalidades criterios de aceptación');
    expect(body?.id).toBe('REQUERIMIENTOS.md');
    expect(body?.body).toContain('Criterios de aceptación');
    const forced = await foker('requirements', 'init', '--lang', 'es', '--force');
    expect(forced.out.data['written']).toBe(true);
    expect((await foker('requirements', 'init', '--lang', 'fr')).code).not.toBe(0);
    expect((await foker('requirements', 'init', '--file', '../evil.md')).code).not.toBe(0);
    expect((await foker('requirements', 'bogus')).code).not.toBe(0);
  });
});

describe('export boundary (ADR-054 rev. 2)', () => {
  it('JSON output, human text and error messages carry no recognised secret', async () => {
    const key = ['sk-', 'proj-', 'Zq7Xw2Lm9Pk4Rt8Vb3Nc6Hd1Jf5Gs0Ya'].join('');
    const added = await foker('autofoker', '--tasks', `Rotate ${key} in the api`, '--scope', 'api/**');
    expect(added.code).toBe(0);
    expect(added.raw).not.toContain(key);
    const failed = await foker('autofoker', key);
    expect(failed.code).not.toBe(0);
    expect(failed.raw).not.toContain(key);
  });
});

describe('parallel scopes (ADR-054 rev. 2)', () => {
  it('independent mapped modules run in parallel; dependent ones stay sequential', async () => {
    write('packages/alpha/work.ts', 'export const a = 1;\n');
    write('packages/bravo/work.ts', 'export const b = 1;\n');
    write('packages/charlie/work.ts', "import { a } from '../alpha/work.js';\nexport const c = a;\n");
    git('add', '-A');
    git('commit', '-qm', 'modules');
    expect((await foker('map')).code).toBe(0);
    const independent = await foker('autofoker', '--tasks', 'Improve alpha; improve bravo', '--scope', 'packages/**');
    expect(independent.code).toBe(0);
    expect(independent.out.data['scopes'].map((s: { scope: string[] }) => s.scope)).toEqual([
      ['packages/alpha/**'],
      ['packages/bravo/**'],
    ]);
    expect(ready(independent)).toEqual(['U01', 'U02']);
    const dependent = await foker('autofoker', '--tasks', 'Improve charlie', '--scope', 'packages/**');
    expect(dependent.out.data['scopes'][0].basis).toBe('default');
    expect(dependent.out.data['scopes'][0].scope).toEqual(['packages/**']);
  });
});

describe('user language (issue #19/#20 messages)', () => {
  const useLanguage = (language: 'en' | 'es' | null) =>
    write(
      'foker.config.yaml',
      `version: 1\n${language ? `integrations:\n  language: ${language}\n` : ''}validation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n`,
    );
  const probe = async () => {
    const dup = await foker('autofoker', '--tasks', 'Build login; Build login', '--scope', 'src/**');
    const bad = await foker('autofoker', '--tasks', 'Another task', '--scope', 'src/**', '--session', 'not a session');
    const error = (bad.out as unknown as { errors?: { code: string; message: string }[] }).errors?.[0];
    return { warnings: (dup.out.warnings ?? []).map((w) => w.message).join(' | '), error, code: bad.code };
  };

  it('follows integrations.language: English, Spanish by default, identical codes and ids', async () => {
    useLanguage('en');
    const en = await probe();
    rmSync(join(root, '.foker/autofoker'), { recursive: true, force: true });
    useLanguage(null);
    const es = await probe();
    expect(en.warnings).toMatch(/Duplicate skipped/);
    expect(en.error?.message).toMatch(/Invalid session id: not a session/);
    expect(es.warnings).toMatch(/Duplicada omitida/);
    expect(es.error?.message).toMatch(/Id de sesión no válido: not a session/);
    expect(es.error?.code).toBe('FKR-INP-001');
    expect(es.error?.code).toBe(en.error?.code);
    expect(es.code).toBe(en.code);
  });

  it('--analyze localizes the test-verification warning', async () => {
    write('package.json', JSON.stringify({ name: 'demo-app', private: true, scripts: { test: 'node --test' } }));
    git('add', '-A');
    git('commit', '-qm', 'node test');
    useLanguage('es');
    const es = await foker('autofoker', '--analyze');
    expect((es.out.warnings ?? []).map((w) => w.message).join('|')).toMatch(/no las ejecuta ni verifica resultados/);
    useLanguage('en');
    const en = await foker('autofoker', '--analyze');
    expect((en.out.warnings ?? []).map((w) => w.message).join('|')).toMatch(/does not run tests or verify results/);
  });

  it('localizes the invalid --host error', async () => {
    useLanguage('en');
    const en = await foker('autofoker', '--analyze', '--host', 'nope');
    const bad = await foker('autofoker', '--resume', '--host', 'nope');
    const message = (bad.out as unknown as { errors?: { message: string }[] }).errors?.[0]?.message ?? '';
    expect(message).toMatch(/--host must be one of .*human/);
    expect(en.code).toBeDefined();
    useLanguage('es');
    const es = await foker('autofoker', '--resume', '--host', 'nope');
    expect((es.out as unknown as { errors?: { message: string }[] }).errors?.[0]?.message).toMatch(/--host debe ser/);
  });
});

describe('cancelled task continuity (ADF-035)', () => {
  it('claim, foker task cancel, resume --host human: paused, no in-flight, not offered, claim refused', async () => {
    await foker('autofoker', '--tasks', 'Build api, Build web', '--scope', 'src/**', '--host', 'claude-code');
    const claim = await foker('autofoker', 'claim', 'U01', '--host', 'claude-code');
    const taskId = claim.out.data['task_id'] as string;
    await new TaskStore(root).cancel(taskId);
    const status = await foker('autofoker', '--status');
    expect(status.code).toBe(0);
    const resumed = await foker('autofoker', '--resume', '--host', 'human');
    expect(resumed.out.data['report'].in_flight).toEqual([]);
    expect(resumed.out.data['report'].released).toEqual([
      expect.objectContaining({ id: 'U01', task_id: taskId, task_state: 'CANCELLED', to: 'paused' }),
    ]);
    const handoff = readFileSync(join(root, '.foker/autofoker/handoff.md'), 'utf8');
    expect(handoff).not.toMatch(/In flight/);
    expect(handoff).toMatch(/unpause U01/);
    expect(ready(resumed)).not.toContain('U01');
    expect(resumed.out.data['next'].claimed).toEqual([]);
    const session = resumed.out.data['session_id'] as string;
    expect((await foker('autofoker', 'claim', 'U01', '--session', session)).code).not.toBe(0);
    expect((await person('autofoker', 'unpause', 'U01', '--session', session)).out.data['status']).toBe('pending');
    // The person's session id is not reused by an agent: the agent opens its own session (a new epoch).
    expect((await foker('autofoker', 'claim', 'U01', '--host', 'claude-code', '--session', session)).code).not.toBe(0);
    const agent = await foker('autofoker', '--resume', '--host', 'claude-code', '--takeover');
    const agentSession = agent.out.data['session_id'] as string;
    expect(agentSession).not.toBe(session);
    const again = await foker('autofoker', 'claim', 'U01', '--host', 'claude-code', '--session', agentSession);
    expect(again.out.data['task_id']).not.toBe(taskId);
    // The person's session was fenced by the takeover.
    expect((await person('autofoker', 'unpause', 'U01', '--session', session)).code).not.toBe(0);
  }, 90_000);
});
