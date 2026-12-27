import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findProjectRoot } from '../src/root.js';

// FST-002: el CLI se prueba como lo usa una persona o un agente, con procesos reales del binario compilado.
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

function foker(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    input: '',
    env: { ...process.env, CI: '', NO_COLOR: '', ...env },
    timeout: 60_000,
  });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker cli proc '));
  await mkdir(join(root, 'src/sub'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"name":"demo","type":"module"}\n');
  await writeFile(join(root, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
  await writeFile(join(root, 'src/sub/use.ts'), "import { add } from '../math.js';\nexport const two = add(1, 1);\n");
  spawnSync('git', ['init', '-q'], { cwd: root });
  const init = foker(root, ['init', '--skip-spec', '--skip-git-hooks', '--targets', 'codex']);
  expect(init.code, init.stderr).toBe(0);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('raíz del proyecto (FST-002 · B-01)', () => {
  it('findProjectRoot sube hasta foker.config.yaml y, sin marcador, devuelve el inicio', () => {
    expect(findProjectRoot(join(root, 'src/sub'))).toBe(root);
    expect(findProjectRoot(root)).toBe(root);
    const outside = tmpdir();
    expect(findProjectRoot(outside)).toBe(outside);
  });

  it('map y task desde un subdirectorio usan la raíz y no crean .foker/ en el subdirectorio', () => {
    const sub = join(root, 'src/sub');
    const begin = foker(sub, ['task', 'begin', 'desde sub', '--scope', 'src/**', '--json']);
    expect(begin.code, begin.stdout).toBe(0);
    const map = JSON.parse(foker(sub, ['map', '--json']).stdout);
    expect(map.data.files).toBe(2);
    expect(existsSync(join(sub, '.foker'))).toBe(false);
    const list = JSON.parse(foker(root, ['task', 'list', '--json']).stdout);
    expect(list.data.map((t: { description: string }) => t.description)).toContain('desde sub');
  });

  it('autofoker desde un subdirectorio usa la raíz; un archivo se busca donde está la persona', async () => {
    const sub = join(root, 'src/sub');
    await writeFile(join(sub, 'request.txt'), 'Add a login page');
    const prompt = foker(sub, ['prompt', '--file', 'request.txt', '--json']);
    expect(prompt.code, prompt.stdout).toBe(0);
    await writeFile(join(sub, 'tasks.yaml'), 'tasks:\n  - title: From the subdirectory\n');
    const add = foker(sub, ['autofoker', '--tasks-file', 'tasks.yaml', '--scope', 'src/**', '--json']);
    expect(add.code, add.stdout).toBe(0);
    // By name: the temporary directory of macOS is a link, and the process sees its real path.
    expect(add.stderr).toMatch(/^foker autofoker: .* \(--cwd\)$/m);
    expect(add.stderr).toContain(`${basename(root)} (--cwd)`);
    expect(existsSync(join(sub, '.foker'))).toBe(false);
    expect(foker(sub, ['autofoker', '--status']).stdout).toContain('From the subdirectory');
    expect(foker(root, ['autofoker', '--status']).stdout).toContain('From the subdirectory');
  });

  it('autofoker --plan en una subcarpeta sin ejecución previa crea ahí el proyecto', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'foker cli plan '));
    try {
      const app = join(parent, 'apps/new');
      await mkdir(app, { recursive: true });
      await writeFile(join(parent, 'foker.config.yaml'), 'version: 1\n');
      await writeFile(
        join(app, 'answers.json'),
        '{"schema_version":1,"name":"New","app_kind":"web","requirements":{"schema_version":1,"idea":"New app","product":{"type":"saas"}}}',
      );
      const plan = foker(app, ['autofoker', '--plan', '--answers', 'answers.json', '--json']);
      expect(plan.code, plan.stdout).toBe(0);
      expect(existsSync(join(app, '.foker/autofoker/state.json'))).toBe(true);
      expect(existsSync(join(parent, '.foker'))).toBe(false);
      // Later calls find that run, not the parent project.
      expect(foker(app, ['autofoker', '--status']).code).toBe(0);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('el hook de política resuelve la raíz desde el cwd que informa el anfitrión', () => {
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: join(root, 'src/sub'),
      tool_input: { file_path: join(root, 'package.json') },
    });
    const run = spawnSync(process.execPath, [bin, 'policy', 'check', '--hook', 'claude-code'], {
      cwd: root,
      input,
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    // Antes del arreglo, la raíz era src/sub y cualquier archivo fuera de ella se denegaba como «fuera del proyecto».
    expect(run.stdout).toBe('');
  });
});

describe('ayuda y errores accionables (FST-004)', () => {
  it('sin argumentos muestra una pantalla breve con por dónde empezar', () => {
    const run = foker(root, []);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Empieza aquí:');
    expect(run.stdout.split('\n').length).toBeLessThan(60);
  });

  it('un grupo sin subcomando muestra su ayuda (exit 0)', () => {
    const run = foker(root, ['task']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('task begin');
    expect(run.stdout).toContain('foker task <subcomando> --help');
    // The index is short and names every command; the whole reference is one flag away.
    const index = foker(root, ['--help']).stdout;
    const all = foker(root, ['--help', '--verbose']).stdout;
    expect(Buffer.byteLength(index)).toBeLessThan(4000);
    expect(index).toContain('foker --help --verbose');
    expect(all).toContain('  --input-tokens: ');
    for (const line of all.split('\n').filter((l) => /^[a-z][\w-]*(?: [\w-]+)?: /.test(l)))
      expect(index).toContain(`  ${line.split(/[ :]/)[0]} `);
  });

  it('un comando mal escrito sugiere el correcto en stderr y en JSON', () => {
    const human = foker(root, ['mapp']);
    expect(human.code).toBe(2);
    expect(human.stdout).toBe('');
    expect(human.stderr).toContain('FKR-INP-001: Comando desconocido: mapp');
    expect(human.stderr).toContain('ayuda: ¿Quisiste decir «foker map»?');
    const json = JSON.parse(foker(root, ['task', 'beginn', '--json']).stdout);
    expect(json.errors[0].hint).toContain('foker task begin');
  });

  it('los avisos y errores llevan color solo con TTY y nunca con NO_COLOR', () => {
    expect(foker(root, ['mapp']).stderr).not.toContain('\x1b[');
    expect(foker(root, ['mapp'], { NO_COLOR: '1' }).stderr).not.toContain('\x1b[');
  });

  it('task list humano es una tabla breve; --json conserva el registro completo', () => {
    const human = foker(root, ['task', 'list']);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(/^ID\s+ESTADO/);
    expect(human.stdout).not.toContain('"schema_version"');
    const json = JSON.parse(foker(root, ['task', 'list', '--json']).stdout);
    expect(json.data[0]).toHaveProperty('schema_version');
  });
});

// root ignora los permisos y Windows no usa los bits de modo POSIX.
const posixPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;
describe('errores del sistema de archivos (FST-006 · B-04)', () => {
  it.skipIf(!posixPermissions)('sin permiso de escritura: error con hint accionable, sin traza', async () => {
    const tasks = join(root, '.foker/tasks');
    await chmod(tasks, 0o555);
    try {
      const run = foker(root, ['task', 'begin', 'sin permiso', '--scope', 'src/**']);
      expect(run.code).toBe(10);
      expect(run.stderr).toContain('ayuda: Sin permiso de escritura');
      expect(run.stderr).not.toMatch(/\n\s+at /);
    } finally {
      await chmod(tasks, 0o755);
    }
  });
});
