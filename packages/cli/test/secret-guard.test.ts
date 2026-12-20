/**
 * Issue #24 (ADR-051): acceso a secretos desde anfitriones compatibles.
 * - `env describe --file` no sigue enlaces simbólicos fuera del proyecto.
 * - El hook PreToolUse de Claude Code deniega leer archivos de `secret_globs` por Bash.
 * Valores sintéticos: nunca aparecen en la salida.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateSecretRead } from '../src/commands/policy.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const SECRET = ['sk', 'live', 'SYNTHETIC0000000000000000'].join('_');
// Igual que DEFAULT_POLICY.secret_globs (packages/policy/src/policy.ts).
const SECRET_GLOBS = ['.env', '.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/*.p12', '**/.npmrc', '**/secrets/**'];

function foker(cwd: string, args: string[], input = '') {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, CI: '', NO_COLOR: '' },
    timeout: 60_000,
  });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

let base: string;
let root: string;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'foker-secret-guard-'));
  root = join(base, 'proj');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(base, 'outside.env'), `API_KEY=${SECRET}\n`);
  await writeFile(join(root, '.env'), `API_KEY=${SECRET}\nPORT=3000\n`);
  spawnSync('git', ['init', '-q'], { cwd: root });
  expect(
    foker(root, ['init', '--skip-spec', '--skip-git-hooks', '--skip-attribution', '--targets', 'claude-code']).code,
  ).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('env describe: contención real', () => {
  it('un enlace simbólico dentro del proyecto que apunta fuera se rechaza sin leerlo', async () => {
    await symlink(join(base, 'outside.env'), join(root, 'link.env'));
    const r = foker(root, ['env', 'describe', '--file', 'link.env']);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/dentro del proyecto/);
    expect(r.out).not.toContain(SECRET);
  });

  it('rutas con .. o absolutas se rechazan', () => {
    for (const file of ['../outside.env', join(base, 'outside.env')]) {
      const r = foker(root, ['env', 'describe', '--file', file]);
      expect(r.code, file).not.toBe(0);
      expect(r.out).not.toContain(SECRET);
    }
  });

  it('un archivo cuyo nombre empieza por «..» dentro del proyecto sí se acepta', async () => {
    await writeFile(join(root, '..local.env'), 'PORT=3000\n');
    const r = foker(root, ['env', 'describe', '--file', '..local.env', '--json']);
    expect(r.code).toBe(0);
  });

  it('el .env propio se describe sin exponer el secreto', () => {
    const r = foker(root, ['env', 'describe']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('__FOKER_SECRET_API_KEY__');
    expect(r.out).not.toContain(SECRET);
  });
});

describe('hook PreToolUse: lectura de secretos por Bash', () => {
  const denied = [
    'cat .env',
    'head -n 3 .env',
    'grep API_KEY .env',
    'cd src && cat ../.env',
    'source .env && echo ok',
    'python3 -c "print(1)" < .env',
    'cp .env /tmp/x',
    'echo $(cat .env)',
    'cat config/.env.production',
    'base64 certs/server.key',
    `cat ${'/proj/.env'}`,
    'bash -c "cat .env"',
    "sh -c 'grep KEY .env'",
    'find . -name .env -exec cat {} +',
    'git show HEAD:.env',
  ];
  const allowed = [
    'ls -la',
    'cat README.md',
    'git status',
    'grep -rn TODO src',
    'cat docs/env.md',
    'echo .env',
    'cat .env.example',
    'cp .env.example .env.sample',
  ];

  it.each(denied)('deniega: %s', (command) => {
    const d = evaluateSecretRead('/proj', command, SECRET_GLOBS);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/foker env describe/);
  });
  it.each(allowed)('permite: %s', (command) => {
    expect(evaluateSecretRead('/proj', command, SECRET_GLOBS).allowed).toBe(true);
  });

  it('el hook real de Claude Code devuelve deny para `cat .env`', () => {
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cat .env' },
      cwd: root,
    });
    const r = foker(root, ['policy', 'check', '--hook', 'claude-code'], input);
    expect(r.code).toBe(0);
    expect(r.out).toContain('"permissionDecision":"deny"');
    expect(r.out).not.toContain(SECRET);
  });
});
