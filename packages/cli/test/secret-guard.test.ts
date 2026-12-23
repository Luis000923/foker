/**
 * Issue #24 (ADR-051): acceso a secretos desde anfitriones compatibles.
 * - `env describe --file` no sigue enlaces simbólicos fuera del proyecto.
 * - El hook PreToolUse de Claude Code deniega leer archivos de `secret_globs` por Bash.
 * Valores sintéticos: nunca aparecen en la salida.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateSecretPath, evaluateSecretRead, toolAction } from '../src/commands/policy.js';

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
    'true & cat .env',
    '{ cat .env; }',
    'if cat .env; then :; fi',
    '! cat .env',
    'time cat .env',
    'timeout 5 cat .env',
    'sudo -u app cat .env',
    'nice bash -c "cat .env"',
    'dd if=.env',
    'paste .env',
    'rev .env',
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
    'pnpm test > out.log 2>&1 & echo .env',
    'timeout 5 pnpm test',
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

describe('hooks of the other hosts (issue #24)', () => {
  const hook = (host: string, input: unknown) =>
    foker(root, ['policy', 'check', '--hook', host], JSON.stringify({ cwd: root, ...(input as object) }));
  const codex = (tool_name: string, tool_input: object) =>
    hook('codex', { hook_event_name: 'PreToolUse', tool_name, tool_input });
  const agy = (name: string, args: object) => hook('antigravity', { toolCall: { id: 't', name, args } });

  it('Codex: denies secret reads, image reads and patches of protected paths; the rest is left to Codex', () => {
    for (const [tool, input] of [
      ['Bash', { command: 'cat .env' }],
      ['Bash', { command: 'bash -c "head -1 apps/web/.env.local"' }],
      ['view_image', { path: join(root, 'secrets/scan.png') }],
      ['apply_patch', { command: '*** Begin Patch\n*** Update File: .codex/hooks.json\n@@\n-a\n+b\n*** End Patch' }],
      ['apply_patch', { command: '*** Begin Patch\n*** Update File: a.ts\n*** Move to: .foker/x\n*** End Patch' }],
    ] as const) {
      const r = codex(tool, input);
      expect(r.code).toBe(0);
      const answer = JSON.parse(r.out).hookSpecificOutput;
      expect(answer, JSON.stringify(input)).toMatchObject({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      });
      expect(r.out).not.toContain(SECRET);
    }
    expect(codex('Bash', { command: 'cat .env.example && pnpm test' }).out).toBe('');
    // The body of a patch is content: text that looks like a dangerous command is not one.
    const doc = '*** Begin Patch\n*** Add File: docs/a.md\n+never run git push or cat .env > x\n*** End Patch';
    expect(codex('apply_patch', { command: doc }).out).toBe('');
  });

  it('Antigravity: denies in its own format and never answers "allow"', () => {
    for (const [name, args] of [
      ['run_command', { CommandLine: 'cat .env', Cwd: root }],
      ['view_file', { AbsolutePath: join(root, '.env') }],
      ['view_file', { AbsolutePath: `file://${join(root, 'api/.env.local')}` }],
      ['grep_search', { Query: 'KEY', SearchPath: join(root, 'secrets/a.txt') }],
      ['write_to_file', { TargetFile: join(root, '.agents/hooks.json'), CodeContent: '{}' }],
    ] as const) {
      const r = agy(name, args);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out), JSON.stringify(args)).toMatchObject({ decision: 'deny' });
      expect(r.out).not.toContain(SECRET);
    }
    for (const [name, args] of [
      ['run_command', { CommandLine: 'pnpm test' }],
      ['view_file', { AbsolutePath: join(root, 'src/a.ts') }],
      ['write_to_file', { TargetFile: join(base, 'artifact.md'), CodeContent: 'cat .env' }],
    ] as const)
      expect(agy(name, args).out.trim(), JSON.stringify(args)).toBe('{}');
  });

  it('denies a shell patch whose directory is not certain', async () => {
    const P = (file: string) =>
      `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${file}\n+cd x\n*** End Patch\nEOF`;
    const run = (command: string) => codex('Bash', { command }).out;
    for (const command of [
      `(cd src) && ${P('foker/rules.md')}`,
      `(cd src && ls); ${P('.claude/settings.json')}`,
      `cd src && cd - && ${P('foker/rules.md')}`,
      `false && cd src; ${P('foker/rules.md')}`,
      `echo 'x; cd src'; ${P('foker/rules.md')}`,
      `cd missing; ${P('foker/rules.md')}`,
      `cd -P .foker && ${P('x')}`,
      `cd $PWD/.foker && ${P('x')}`,
      `cd .fo\\ker && ${P('x')}`,
      `pushd .foker && ${P('x')}`,
      `which apply_patch && cd .foker && ${P('x')}`,
      `${P('a.md')}\ncd .foker && ${P('x')}`,
      `# *** Begin Patch\ncd .foker && ${P('x')}`,
      `env -C .foker ${P('x')}`,
      `: '*** Begin Patch'; cd .foker; : '*** End Patch'\n${P('x')}`,
      `# *** Begin Patch\ncd .foker\n# *** End Patch\n${P('x')}`,
      `cd nope && ${P('a')}\n${P('foker/rules.md')}`,
      `cd src && apply_patch <<'EOF' &\n*** Begin Patch\n*** Add File: a\n+x\n*** End Patch\nEOF\n${P('foker/rules.md')}`,
      `sh -c "cd .foker && ${P('x')}"`,
      `cd .foker && ${P('x')}`,
      P('foker/rules.md'),
    ])
      expect(run(command), command).toContain('"deny"');
    for (const command of [
      P('src/a.ts'),
      `cd src && ${P('a.ts')}`,
      `cd "src" && ${P('a.ts')}`,
      'cd src && grep apply_patch a.ts',
      `${P('src/a.ts')}\ncd src && pnpm test`,
      P('src/a.md').replace('+cd x', '+cd src then apply_patch'),
    ])
      expect(run(command), command).toBe('');
  });

  it('judges a patch as Codex applies it: indented headers, session directory, shell form', async () => {
    const patch = (header: string) => `*** Begin Patch\n${header}\n@@\n-a\n+b\n*** End Patch`;
    const at = (cwd: string, command: string, tool = 'apply_patch') =>
      hook('codex', { cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }).out;
    const sub = join(root, 'foker');
    await mkdir(sub, { recursive: true });
    for (const out of [
      at(root, patch('  *** Update File: .codex/hooks.json')),
      at(root, patch('\t*** Update File: .foker/x')),
      at(sub, patch('*** Update File: rules.md')),
      at(sub, patch('*** Update File: ../.codex/hooks.json')),
      at(sub, patch('*** Update File: ../../outside.ts')),
      at(root, `apply_patch <<'EOF'\n${patch('*** Update File: .codex/hooks.json')}\nEOF`, 'Bash'),
      at(root, `cd foker && apply_patch <<'EOF'\n${patch('*** Update File: rules.md')}\nEOF`, 'Bash'),
    ])
      expect(out).toContain('"permissionDecision":"deny"');
    expect(at(root, `cd src && apply_patch <<'EOF'\n${patch('*** Add File: ../lib/a.ts')}\nEOF`, 'Bash')).toBe('');
    expect(at(join(root, 'src'), patch('*** Add File: ../lib/a.ts'))).toBe('');
  });

  it('follows links: a project opened through one, and a link to a protected or secret file', async () => {
    const link = join(base, 'opened');
    await symlink(root, link, 'junction');
    await mkdir(join(root, '.foker'), { recursive: true });
    await symlink(join(root, '.foker'), join(root, 'src/state'), 'junction');
    await mkdir(join(root, 'secrets'), { recursive: true });
    await symlink(join(root, 'secrets'), join(root, 'src/plain'), 'junction');
    const denied = (out: string) => expect(JSON.parse(out)).toMatchObject({ decision: 'deny' });
    denied(agy('write_to_file', { TargetFile: join(link, '.agents/hooks.json') }).out);
    denied(agy('write_to_file', { TargetFile: join(root, 'src/state/trust.json') }).out);
    denied(agy('view_file', { AbsolutePath: join(root, 'src/plain/a.txt') }).out);
    denied(agy('grep_search', { SearchPath: root, Query: '.', Includes: ['.env*'] }).out);
    expect(agy('write_to_file', { TargetFile: join(link, 'src/a.ts') }).out.trim()).toBe('{}');
    expect(agy('grep_search', { SearchPath: root, Query: '.', Includes: ['*.ts', '!.env'] }).out.trim()).toBe('{}');
  });

  it('a project kept under a directory called secrets is readable; its own secrets are not', () => {
    const at = '/home/x/secrets/proj';
    expect(evaluateSecretPath(at, `${at}/src/a.ts`, SECRET_GLOBS, at).allowed).toBe(true);
    expect(evaluateSecretPath(at, 'src/a.ts', SECRET_GLOBS, at).allowed).toBe(true);
    for (const path of ['.env', `${at}/secrets/a`, '../other/a', '/home/x/.npmrc'])
      expect(evaluateSecretPath(at, path, SECRET_GLOBS, at).allowed, path).toBe(false);
  });

  it('an unknown host is an error and a call without arguments is not judged', () => {
    expect(hook('other', {}).code).not.toBe(0);
    expect(agy('view_file', {}).out.trim()).toBe('{}');
    expect(toolAction('codex', root, {})).toEqual({ command: undefined, writes: [], reads: [] });
  });

  it('sync writes the hooks, keeps those of the person and removes only its own', async () => {
    const project = join(base, 'hosts');
    await mkdir(join(project, '.codex'), { recursive: true });
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: './mine.sh' }] };
    await writeFile(join(project, '.codex/hooks.json'), JSON.stringify({ hooks: { PreToolUse: [mine] } }));
    spawnSync('git', ['init', '-q'], { cwd: project });
    const init = ['init', '--skip-spec', '--skip-git-hooks', '--skip-attribution', '--targets', 'codex,antigravity'];
    expect(foker(project, init).code).toBe(0);
    const read = async (path: string) => JSON.parse(await readFile(join(project, path), 'utf8'));
    const commands = JSON.stringify(await read('.codex/hooks.json'));
    expect(commands).toContain('./mine.sh');
    expect(commands).toContain('policy check --hook codex');
    expect(JSON.stringify(await read('.agents/hooks.json'))).toContain('policy check --hook antigravity');
    // A project permission profile would replace a stricter sandbox chosen by the person.
    expect(await readFile(join(project, '.codex/config.toml'), 'utf8')).not.toMatch(
      /default_permissions|\[permissions/,
    );
    const config = join(project, 'foker.config.yaml');
    const text = await readFile(config, 'utf8');
    await writeFile(config, text.replace(/^( *)- codex$/m, '$1- claude-code').replace(/^ *- antigravity\n/m, ''));
    expect(foker(project, ['sync']).code).toBe(0);
    expect(existsSync(join(project, '.agents/hooks.json'))).toBe(false);
    expect(await read('.codex/hooks.json')).toEqual({ hooks: { PreToolUse: [mine] } });
  });
});
