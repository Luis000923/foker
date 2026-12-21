import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approveLegacyTrust, listSkills, submitTask, TaskStore } from '@foker/engine';
import { loadRoles } from '@foker/integrations';
import { validate } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import { BUILTIN_COMMANDS, checkCommand, dispatch, finish, listRuns, loadCommands, readRun } from '../src/index.js';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'devcmd-'));
  const trustBaseDir = mkdtempSync(join(tmpdir(), 'devcmd-trust-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  write('package.json', JSON.stringify({ name: 'app', private: true }));
  write('.gitignore', '.foker/\n');
  write('src/db/client.ts', 'export const db = { query: (sql: string) => sql };\n');
  write(
    'src/api/users.ts',
    "import { db } from '../db/client';\nexport function listUsers() {\n  return db.query('select');\n}\n",
  );
  write(
    'src/components/UserList.tsx',
    "import { listUsers } from '../api/users';\nexport function UserList() {\n  return listUsers();\n}\n",
  );
  write('src/api/users.test.ts', "import { listUsers } from './users';\nlistUsers();\n");
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'feat: base');
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  return { root, trustBaseDir, write };
}
const base = { interactive: false } as const;
const CATALOG = [
  'schema_version: 1',
  'providers: { alpha: { enabled: true } }',
  'models:',
  '  - { id: eco, provider: alpha, tier: economy, authorized: true, cost: { input_per_mtok: 1, output_per_mtok: 2 }, host_ids: { claude-code: alias-eco } }',
  '  - { id: mid, provider: alpha, tier: standard, authorized: true }',
  '  - { id: adv, provider: alpha, tier: advanced, authorized: true }',
  '  - { id: top, provider: alpha, tier: frontier, authorized: true }',
  '',
].join('\n');

describe('Command Registry', () => {
  it('el catálogo cubre los 37 comandos del encargo, valida con dev-command/v1 y es coherente con roles y skills', async () => {
    const expected =
      'analyze explain map trace impact implement refactor optimize generate migrate debug fix logs root-cause security pentest deps hardening secrets test coverage review regression validate docs readme api-docs changelog ui ux design-system responsive commit pr branch diff cherry-pick'.split(
        ' ',
      );
    expect(BUILTIN_COMMANDS.map((c) => c.name).sort()).toEqual([...expected].sort());
    const roles = await loadRoles();
    const skills = new Set((await listSkills(process.cwd())).map((s) => s.name));
    for (const c of BUILTIN_COMMANDS) {
      const result = validate('dev-command', c);
      expect(result.ok, `${c.name}: ${JSON.stringify(result.ok ? [] : result.issues)}`).toBe(true);
      expect(checkCommand(c, roles, skills), c.name).toEqual([]);
      for (const discovery of ['help', 'commands', 'agents', 'skills', 'models', 'status', 'finish'])
        expect(c.name).not.toBe(discovery);
    }
  });

  it('comandos de proyecto: se cargan si son válidos; nunca sombrean ni amplían permisos del rol', async () => {
    const { root, write } = await fixture();
    write(
      'foker/commands/hello.yaml',
      'schema_version: 1\nname: hello\ndescription: Saluda\ncategory: custom\nagent: foker-analyst\nkind: docs\nmodes: [analyze]\npermissions: [read]\ncontext: {strategy: none}\noutput: [Saludo]\ndone: [Saluda]\n',
    );
    write(
      'foker/commands/explain.yaml',
      'schema_version: 1\nname: explain\ndescription: x\ncategory: custom\nagent: foker-analyst\nkind: docs\nmodes: [analyze]\npermissions: [read]\ncontext: {strategy: none}\noutput: [x]\ndone: [x]\n',
    );
    write(
      'foker/commands/escalate.yaml',
      'schema_version: 1\nname: escalate\ndescription: x\ncategory: custom\nagent: foker-analyst\nkind: docs\nmodes: [analyze, execute]\npermissions: [read, write]\ncontext: {strategy: none}\noutput: [x]\ndone: [x]\n',
    );
    const { commands, warnings } = await loadCommands(root, await loadRoles());
    expect(commands.find((c) => c.command.name === 'hello')?.source).toBe('foker/commands/hello.yaml');
    expect(warnings.join('\n')).toMatch(/explain.yaml ignorado: ya existe/);
    expect(warnings.join('\n')).toMatch(/escalate.yaml ignorado: .*no admite el permiso write/);
    const brief = await dispatch(root, 'hello', { ...base, args: [] });
    expect(brief.command.source).toBe('foker/commands/hello.yaml');
    await expect(dispatch(root, 'nope', { ...base, args: [] })).rejects.toThrow(/Comando desconocido/);
  });
});

describe('Dispatcher', () => {
  it('explain: un agente económico, solo lectura, contexto mínimo; sin Autofoker ni tarea', async () => {
    const { root } = await fixture();
    const b = await dispatch(root, 'explain', { ...base, args: ['src/api/users.ts'] });
    expect(b).toMatchObject({ status: 'dispatched', mode: 'analyze', task_id: null });
    expect(b.agent.name).toBe('foker-analyst');
    expect(b.model).toMatchObject({ tier: 'economy', binding: 'inherit', model: null });
    expect(b.permissions.effective).toEqual(['read', 'analyze']);
    expect(b.tools).not.toContain('foker_task_submit');
    expect(b.context.pack?.files).toContain('src/api/users.ts');
    expect(b.collaborators).toEqual([]);
    expect(existsSync(join(root, '.foker/autofoker'))).toBe(false);
    expect((await readRun(root, b.run_id)).status).toBe('dispatched');
  });

  it('impact y trace usan el Project Map', async () => {
    const { root } = await fixture();
    const impact = await dispatch(root, 'impact', { ...base, args: ['src/db/client.ts'] });
    const deps = (impact.facts.find((f) => f.name === 'impact')?.data['dependents'] ?? []) as { id: string }[];
    expect(deps.map((d) => d.id)).toEqual(expect.arrayContaining(['src/api/users.ts', 'src/components/UserList.tsx']));
    const trace = await dispatch(root, 'trace', { ...base, args: ['src/components/UserList.tsx'], to: 'db/client' });
    expect(trace.facts[0]?.data['path']).toEqual([
      'src/components/UserList.tsx',
      'src/api/users.ts',
      'src/db/client.ts',
    ]);
  });

  it('reutiliza el análisis mientras el mapa no cambia y lo invalida cuando cambia', async () => {
    const { root, write } = await fixture();
    const first = await dispatch(root, 'analyze', { ...base, args: [] });
    const second = await dispatch(root, 'analyze', { ...base, args: [] });
    expect([first.context.cache, second.context.cache]).toEqual(['miss', 'hit']);
    expect(second.facts.find((f) => f.name === 'structure')).toEqual(first.facts.find((f) => f.name === 'structure'));
    write('src/db/client.ts', 'export const db = { query: (sql: string) => sql.trim() };\n');
    expect((await dispatch(root, 'analyze', { ...base, args: [] })).context.cache).toBe('miss');
  });

  it('elige el rol por objetivo y usa el Model Router con catálogo, escalado y presupuesto', async () => {
    const { root, write } = await fixture();
    write('foker/config/models.yaml', CATALOG);
    const front = await dispatch(root, 'generate', { ...base, args: ['tabla'], targets: ['src/components/**'] });
    expect(front.agent.name).toBe('foker-frontend');
    const back = await dispatch(root, 'generate', { ...base, args: ['endpoint'], targets: ['src/api/orders.ts'] });
    expect(back.agent.name).toBe('foker-backend');
    const db = await dispatch(root, 'generate', { ...base, args: ['modelo'], targets: ['prisma/schema.prisma'] });
    expect(db.agent.name).toBe('foker-database');

    const explain = await dispatch(root, 'explain', { ...base, args: ['src/api/users.ts'], host: 'claude-code' });
    expect(explain.model).toMatchObject({ model: 'eco', host_model: 'alias-eco', binding: 'model' });
    const security = await dispatch(root, 'security', { ...base, args: [] });
    expect(security.model.tier).toBe('advanced');
    const retry = await dispatch(root, 'explain', { ...base, args: ['src/api/users.ts'], retry: explain.run_id });
    expect(retry.model.tier).toBe('standard');
    expect((await readRun(root, retry.run_id)).retry_of).toBe(explain.run_id);

    write('foker/config/models.yaml', `${CATALOG}budget: { max_tokens: 10, per_task_tokens: 1000 }\n`);
    const blocked = await dispatch(root, 'explain', { ...base, args: ['src/api/users.ts'] });
    expect(blocked.status).toBe('blocked');
  });

  it('modos: assist propone sin escribir; execute exige alcance, crea tarea Foker y solo COMPLETED es éxito', async () => {
    const { root, trustBaseDir, write } = await fixture();
    const assist = await dispatch(root, 'fix', { ...base, args: ['error al listar'], targets: ['src/api/users.ts'] });
    expect(assist.mode).toBe('assist');
    expect(assist.permissions.withheld).toEqual(['write', 'exec']);
    expect(assist.task_id).toBeNull();
    await expect(dispatch(root, 'fix', { ...base, args: ['x'], mode: 'execute' })).rejects.toThrow(/--target/);
    await expect(
      dispatch(root, 'fix', { ...base, args: ['x'], targets: ['foker/config/models.yaml'], mode: 'execute' }),
    ).rejects.toThrow();
    await expect(dispatch(root, 'explain', { ...base, args: ['src/a.ts'], mode: 'execute' })).rejects.toThrow(
      /no admite --mode execute/,
    );

    const exec = await dispatch(root, 'fix', {
      ...base,
      args: ['error al listar'],
      targets: ['src/api'],
      mode: 'execute',
    });
    expect(exec.task_id).toMatch(/^tsk_/);
    expect(exec.collaborators).toEqual([]);
    const task = await new TaskStore(root).get(exec.task_id as string);
    expect(task.scope.paths).toEqual(['src/api/**']);
    const early = await finish(root, exec.run_id, { result: 'success' });
    expect(early.status).toBe('unverified');

    const again = await dispatch(root, 'fix', { ...base, args: ['otra'], targets: ['src/api'], mode: 'execute' });
    await new TaskStore(root).cancel(exec.task_id as string);
    write(
      'src/api/users.ts',
      "import { db } from '../db/client';\nexport function listUsers() {\n  return db.query('select 1');\n}\n",
    );
    expect((await submitTask(root, again.task_id as string, { trustBaseDir })).state).toBe('COMPLETED');
    const done = await finish(root, again.run_id, {
      result: 'success',
      inputTokens: 1000,
      outputTokens: 500,
      amount: 0.01,
    });
    expect(done).toMatchObject({ status: 'success', input_tokens: 1000, output_tokens: 500 });
    expect(done.cost).toEqual({ amount: 0.01, currency: 'USD', source: 'provider' });
    expect(done.duration_ms).toBeGreaterThanOrEqual(0);
    await expect(finish(root, again.run_id, { result: 'failed' })).rejects.toThrow(/ya está cerrada/);
  });

  it('permisos con barrera: sin TTY no se autorizan; pentest solo contra orígenes autorizados', async () => {
    const { root, write } = await fixture();
    await expect(
      dispatch(root, 'pentest', { ...base, args: [], mode: 'execute', url: 'https://example.com' }),
    ).rejects.toThrow(/authorized-targets/);
    write('foker/config/authorized-targets.yaml', 'targets: ["http://localhost:3000"]\n');
    const needs = await dispatch(root, 'pentest', {
      ...base,
      args: [],
      mode: 'execute',
      url: 'http://localhost:3000/x',
    });
    expect(needs.status).toBe('needs_authorization');
    expect(needs.facts).toEqual([]);
    const denied = await dispatch(root, 'cherry-pick', {
      args: ['abc1234'],
      mode: 'execute',
      interactive: true,
      confirm: async () => false,
    });
    expect(denied.status).toBe('needs_authorization');
    const allowed = await dispatch(root, 'cherry-pick', {
      args: ['abc1234'],
      mode: 'execute',
      interactive: true,
      confirm: async () => true,
    });
    expect(allowed).toMatchObject({ status: 'dispatched', permissions: { authorized: ['destructive'] } });
    const analyze = await dispatch(root, 'pentest', { ...base, args: [] });
    expect(analyze.permissions.effective).toEqual(['read', 'analyze']);
  });

  it('secrets nunca imprime el valor y añade colaboradores solo con hallazgos', async () => {
    const { root, write } = await fixture();
    const clean = await dispatch(root, 'security', { ...base, args: [] });
    expect(clean.collaborators).toEqual([]);
    const key = ['AKIA', 'Q3VZ7M2K9XP4TRW8'].join('');
    write('src/config.ts', `export const k = '${key}';\n`);
    const b = await dispatch(root, 'secrets', { ...base, args: [] });
    const fact = b.facts.find((f) => f.name === 'secrets');
    expect(fact?.findings.some((f) => f.file === 'src/config.ts' && f.severity === 'critical')).toBe(true);
    expect(JSON.stringify(b)).not.toContain(key);
    const sec = await dispatch(root, 'security', { ...base, args: [] });
    expect(sec.collaborators.map((c) => c.agent)).toEqual(['foker-architect', 'foker-qa']);
  });

  it('review/commit/changelog/logs: hechos de git y logs reales', async () => {
    const { root, write } = await fixture();
    write('src/db/client.ts', 'export const db = { query: (sql: string) => sql.toUpperCase() };\n');
    const review = await dispatch(root, 'review', { ...base, args: [] });
    expect(review.facts.find((f) => f.name === 'diff')?.data['files']).toEqual([
      { file: 'src/db/client.ts', added: 1, removed: 1 },
    ]);
    const impacted = (review.facts.find((f) => f.name === 'impact')?.data['dependents'] ?? []) as { id: string }[];
    expect(impacted.map((d) => d.id)).toContain('src/api/users.ts');
    const commit = await dispatch(root, 'commit', { ...base, args: [] });
    expect(commit.facts.find((f) => f.name === 'conventions')?.data['commit_style']).toBe('conventional-commits');
    const changelog = await dispatch(root, 'changelog', { ...base, args: [] });
    expect(changelog.facts[0]?.data['groups']).toEqual({ feat: 1 });

    write(
      'logs/app.log',
      [
        '2026-01-01T10:00:00Z ERROR connect ECONNREFUSED 127.0.0.1:5432 at src/db/client.ts:1',
        '2026-01-01T10:00:05Z ERROR connect ECONNREFUSED 127.0.0.1:5432 at src/db/client.ts:1',
        '2026-01-01T10:01:00Z WARN 401 Unauthorized token expired password=hunter2hunter2',
        'info ok',
      ].join('\n'),
    );
    const logs = await dispatch(root, 'logs', { ...base, args: [], log: 'logs/app.log' });
    const findings = logs.facts[0]?.findings ?? [];
    expect(findings[0]).toMatchObject({ file: 'src/db/client.ts' });
    expect(findings[0]?.message).toMatch(/\[conexión\] ×2/);
    expect(findings.some((f) => f.message.startsWith('[autenticación]'))).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('hunter2hunter2');
  });

  it('registra cada ejecución y valida entradas', async () => {
    const { root } = await fixture();
    await expect(dispatch(root, 'implement', { ...base, args: [] })).rejects.toThrow(/objetivo/);
    await expect(dispatch(root, 'explain', { ...base, args: ['../etc/passwd'] })).rejects.toThrow(/fuera del proyecto/);
    await dispatch(root, 'map', { ...base, args: [] });
    const runs = await listRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ command: 'map', agent: 'foker-analyst', tier: 'economy', binding: 'inherit' });
    await expect(readRun(root, '../x')).rejects.toThrow(/inválido/);
  });
});

describe('Documentación', () => {
  it('la arquitectura lista todos los comandos incluidos', async () => {
    const { readFileSync } = await import('node:fs');
    const doc = readFileSync(join(__dirname, '../../../docs/dev-commands/ARCHITECTURE.md'), 'utf8');
    for (const c of BUILTIN_COMMANDS) expect(doc, c.name).toContain(`| \`${c.name}\` | ${c.category} |`);
  });
});
