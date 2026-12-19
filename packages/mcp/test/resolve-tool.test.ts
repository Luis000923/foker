/**
 * Issue #24 (ADR-051) · foker_task_resolve por MCP: sin apply no hay efectos; con apply:true aplica solo
 * preautorizaciones humanas ya existentes; MCP no tiene herramienta para crearlas.
 * Repositorios y preautorizaciones en temporales (options.trustBaseDir); secretos solo sintéticos.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantStore, loadConfig, submitTask, TaskStore, TrustStore } from '@foker/engine';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createFokerServer } from '../src/index.js';

const dirs: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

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
const BASE_DEPS = { zod: '3.23.8' };
const NEW_DEPS = { zod: '3.23.8', 'left-pad': '1.3.0' };
const PKG_BASE = pkg(BASE_DEPS);
const PKG_DEP = pkg(NEW_DEPS);
const CHECK =
  "import { readFileSync } from 'node:fs'; if (readFileSync('src/a.ts','utf8').includes('BAD')) process.exit(1);\n";

async function fixture() {
  const root = temp('res-repo-');
  const base = temp('res-base-');
  const tools = temp('res-tools-');
  writeFileSync(join(tools, 'check.mjs'), CHECK);
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const config = () =>
    [
      'version: 1',
      'validation:',
      '  profiles:',
      '    default: { checks: [content, secrets] }',
      '  checks:',
      `    content: { run: ["node", ${JSON.stringify(join(tools, 'check.mjs'))}], timeout_s: 60 }`,
      '    secrets: { builtin: secret-scan }',
      '',
    ].join('\n');
  write('foker.config.yaml', config());
  for (const [path, text] of Object.entries({
    '.gitignore': '.env\ndist/\n.foker/\n',
    'AGENTS.md': '# Reglas\n',
    'README.md': 'hola\n',
    'data.json': '{"a":1}\n',
    'package.json': PKG_BASE,
    'pnpm-lock.yaml': lock(BASE_DEPS),
    'src/a.ts': 'export const a = 1;\n',
  }))
    write(path, text);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'res@example.invalid');
  git(root, 'config', 'user.name', 'res');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const trust = async () => {
    const loaded = await loadConfig(root);
    await new TrustStore(base).approve(root, loaded.commandsHash, 'test');
  };
  await trust();
  const store = new TaskStore(root, { authzBaseDir: base });
  const grants = new GrantStore(base);
  return { root, base, write, store, grants };
}

type Fx = Awaited<ReturnType<typeof fixture>>;

async function awaitingDeps(f: Fx) {
  const task = await f.store.begin({ description: 'deps', scope: { paths: ['**'] } });
  f.write('package.json', PKG_DEP);
  f.write('pnpm-lock.yaml', lock(NEW_DEPS));
  const result = await submitTask(f.root, task.task_id, { trustBaseDir: f.base });
  expect(result.state).toBe('AWAITING_APPROVAL');
  return task.task_id;
}
const grantFor = async (f: Fx) =>
  f.grants.create({
    root: f.root,
    categories: ['dependency_change'],
    paths: ['package.json', 'pnpm-lock.yaml'],
    reason: 'test',
    ttlMs: 3_600_000,
    createdBy: 'cli:tester',
    policy: (await loadConfig(f.root)).policy,
    origin: 'cli',
  });

async function connect(f: Fx) {
  const server = await createFokerServer({ root: f.root, trustBaseDir: f.base, stderr: () => {} });
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  clients.push(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return client;
}
const resolveCall = async (client: Client, task_id: string, apply?: boolean) => {
  const r = await client.callTool({
    name: 'foker_task_resolve',
    arguments: { task_id, ...(apply === undefined ? {} : { apply }) },
  });
  return r as { isError?: boolean; structuredContent?: Record<string, unknown> };
};
const journalText = (f: Fx, id: string) => {
  const p = join(f.root, '.foker/resolutions', `${id}.jsonl`);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};

describe('foker_task_resolve (MCP, issue #24)', () => {
  it('sin apply (y con apply:false) es solo diagnóstico: sin diario, sin usos, sin aprobación', async () => {
    const f = await fixture();
    const id = await awaitingDeps(f);
    const grant = await grantFor(f);
    const client = await connect(f);
    for (const apply of [undefined, false]) {
      const r = await resolveCall(client, id, apply);
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({
        resolution: 'auto',
        reason: 'all_covered_by_grants',
        grants: [grant.id],
      });
    }
    expect(journalText(f, id)).toBe('');
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(0);
    const task = await f.store.inspect(id);
    expect(task.state).toBe('AWAITING_APPROVAL');
    expect(task.approvals).toHaveLength(0);
  });

  it('con apply:true aprueba con actor grant: y deja auto_approved en el diario', async () => {
    const f = await fixture();
    const id = await awaitingDeps(f);
    const grant = await grantFor(f);
    const client = await connect(f);
    const r = await resolveCall(client, id, true);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent?.['record']).toMatchObject({ outcome: 'auto_approved', grants: [grant.id], tokens: 0 });
    expect(['APPROVED', 'COMPLETED']).toContain(r.structuredContent?.['state']);
    const lines = journalText(f, id)
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { outcome: string });
    expect(lines.map((l) => l.outcome)).toEqual(['intent', 'auto_approved']);
    expect((await f.store.inspect(id)).approvals.at(-1)?.actor).toBe(`grant:${grant.id}`);
    expect((await f.grants.forRepo(f.root))[0]?.uses).toBe(1);
  });

  it('con apply:true y sin preautorización conserva el bloqueo (no hay vía para crearla)', async () => {
    const f = await fixture();
    const id = await awaitingDeps(f);
    const client = await connect(f);
    const r = await resolveCall(client, id, true);
    expect(r.structuredContent?.['record']).toMatchObject({ outcome: 'kept_blocked' });
    expect(r.structuredContent?.['diagnosis']).toMatchObject({ resolution: 'human' });
    expect((await f.store.inspect(id)).state).toBe('AWAITING_APPROVAL');
    expect(await f.grants.forRepo(f.root)).toHaveLength(0);
  });

  it('MCP no expone ninguna herramienta para crear o conceder preautorizaciones', async () => {
    const f = await fixture();
    const client = await connect(f);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('foker_task_resolve');
    expect(names.filter((n) => /grant|approv|preauth/i.test(n))).toEqual([]);
    const schema = (await client.listTools()).tools.find((t) => t.name === 'foker_task_resolve')?.inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(['apply', 'task_id']);
    expect(await f.grants.forRepo(f.root)).toHaveLength(0);
  });
});
