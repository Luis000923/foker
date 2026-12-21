/**
 * Issue #24 (ADR-051) · Ninguna salida del motor de resolución ni de `env describe` filtra secretos.
 * Los valores se generan en cada ejecución (sintéticos) y viven solo en repositorios temporales.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveCommands } from '../../cli/src/commands/resolve.js';
import type { Context } from '../../cli/src/types.js';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { loadConfig } from '../src/config.js';
import { diagnoseTask, GrantStore, resolutionHistory, resolveTask } from '../src/resolve/index.js';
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
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const rand = (n = 24) => randomBytes(n).toString('hex');

const SHA = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
const lock = (deps: Record<string, string>) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    ...Object.entries(deps).flatMap(([n, v]) => [`      ${n}:`, `        specifier: ${v}`, `        version: ${v}`]),
    '',
    'packages:',
    '',
    ...Object.entries(deps).flatMap(([n, v]) => [`  ${n}@${v}:`, `    resolution: {integrity: ${SHA}}`, '']),
  ].join('\n');
const pkg = (deps: Record<string, string>) =>
  `${JSON.stringify({ name: 'x', packageManager: 'pnpm@10.0.0', dependencies: deps }, null, 2)}\n`;

/** Todos los archivos (texto) bajo un directorio. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === '.git' || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function ctx(cwd: string, base: string, args: string[] = [], flags: Context['flags'] = {}): Context {
  const lines: string[] = [];
  return {
    env: {},
    trustBaseDir: base,
    display: (m) => lines.push(m),
    log: (m) => lines.push(m),
    cwd,
    flags,
    args,
    nonInteractive: true,
    color: false,
  };
}
const command = (name: string) => {
  const c = resolveCommands.find((x) => x.name === name);
  if (!c) throw new Error(name);
  return c;
};

describe('resolución y entorno sin fugas de secretos', () => {
  it('env describe, diagnóstico, resolución, diario, grants y evidencia no contienen los valores; .env intacto', async () => {
    const root = temp('res-sec-');
    const base = temp('res-sec-base-');
    const tools = temp('res-sec-tools-');
    writeFileSync(join(tools, 'ok.mjs'), 'process.exit(0);\n');
    const secrets = {
      API_TOKEN: `tok_${rand()}`,
      DATABASE_URL: `postgres://admin:${rand(12)}@db.internal:5432/app`,
      STRIPE_SECRET_KEY: `sk_live_${rand()}`,
      JWT_SALT: rand(16),
      SESSION_COOKIE: rand(20),
    };
    const envText = `${[
      '# Puerto público',
      'PORT=3000',
      'NODE_ENV=production',
      ...Object.entries(secrets).map(([k, v]) => `${k}=${v}`),
    ].join('\n')}\n`;
    const write = (path: string, text: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write(
      'foker.config.yaml',
      `version: 1\nvalidation:\n  profiles:\n    default: { checks: [ok, secrets] }\n  checks:\n    ok: { run: ["node", ${JSON.stringify(join(tools, 'ok.mjs'))}], timeout_s: 60 }\n    secrets: { builtin: secret-scan }\n`,
    );
    write('.gitignore', '.env\n');
    write('.env', envText);
    write('.env.example', 'PORT=3000\nNODE_ENV=development\nAPI_TOKEN=\nDATABASE_URL=\n');
    write('package.json', pkg({ zod: '3.23.8' }));
    write('pnpm-lock.yaml', lock({ zod: '3.23.8' }));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'res@example.invalid');
    git(root, 'config', 'user.name', 'res');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
    const before = sha(join(root, '.env'));

    const outputs: string[] = [];
    // env describe: salida humana y JSON.
    const env = await command('env describe').run(ctx(root, base));
    outputs.push(env.human ?? '', JSON.stringify(env.data));
    expect(env.human).toContain('PORT=3000');
    expect(env.human).toContain('__FOKER_SECRET_API_TOKEN__');

    // Tarea con cambio de dependencia + grant + resolución.
    const store = new TaskStore(root, { authzBaseDir: base });
    const task = await store.begin({ description: 'deps', scope: { paths: ['**'] } });
    write('package.json', pkg({ zod: '3.23.8', 'left-pad': '1.3.0' }));
    write('pnpm-lock.yaml', lock({ zod: '3.23.8', 'left-pad': '1.3.0' }));
    expect((await submitTask(root, task.task_id, { trustBaseDir: base })).state).toBe('AWAITING_APPROVAL');
    const opts = { grantsBaseDir: base, authzBaseDir: base };
    const loaded = await loadConfig(root);
    const grant = await new GrantStore(base).create({
      root,
      categories: ['dependency_change'],
      paths: ['package.json', 'pnpm-lock.yaml'],
      reason: 'deps rutinarias',
      ttlMs: 3_600_000,
      createdBy: 'cli:tester',
      policy: loaded.policy,
      origin: 'cli',
    });
    const diagnose = await command('task diagnose').run(ctx(root, base, [task.task_id]));
    outputs.push(
      diagnose.human ?? '',
      JSON.stringify(diagnose.data),
      JSON.stringify(await diagnoseTask(root, task.task_id, opts)),
    );
    const resolved = await command('task resolve').run(ctx(root, base, [task.task_id]));
    outputs.push(resolved.human ?? '', JSON.stringify(resolved.data));
    expect((await store.inspect(task.task_id)).state).toBe('COMPLETED');
    const listed = await command('approvals list').run(ctx(root, base));
    outputs.push(listed.human ?? '', JSON.stringify(listed.data));
    outputs.push(JSON.stringify(await resolutionHistory(root, task.task_id)));
    outputs.push(readFileSync(new GrantStore(base).path, 'utf8'));
    outputs.push(JSON.stringify(await store.ledger(task.task_id)), JSON.stringify(await store.inspect(task.task_id)));
    expect(grant.id).toMatch(/^grt_/);
    // Una segunda resolución (nada que hacer) tampoco filtra.
    outputs.push(JSON.stringify((await resolveTask(root, task.task_id, opts)).record));

    // Todo archivo de estado de Foker: diario, evidencia, ledger…
    for (const file of walk(join(root, '.foker'))) outputs.push(readFileSync(file, 'utf8'));
    for (const file of walk(base)) outputs.push(readFileSync(file, 'utf8'));

    const all = outputs.join('\n');
    for (const [name, value] of Object.entries(secrets)) {
      expect(all, `valor de ${name}`).not.toContain(value);
      const part = value.split(/[:@/]/).find((p) => p.length >= 16);
      if (part) expect(all, `fragmento de ${name}`).not.toContain(part);
    }
    expect(sha(join(root, '.env'))).toBe(before);
    expect(readFileSync(join(root, '.env'), 'utf8')).toBe(envText);
  });

  it('env describe sin .env ni .env.example falla sin leer nada más', async () => {
    const root = temp('res-sec-empty-');
    await expect(command('env describe').run(ctx(root, temp('b-')))).rejects.toThrow(/entorno/);
  });
});
