import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devCommandFile } from '@foker/integrations';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

let root: string;
let config: string;
let env: NodeJS.ProcessEnv;

async function cli(args: string[], options: { tty?: boolean; answer?: boolean; cwd?: string } = {}) {
  const out: string[] = [];
  const asked: string[] = [];
  const io: IO = {
    stdout: (t) => out.push(t),
    stderr: () => {},
    isTTY: Boolean(options.tty),
    confirm: async (question) => {
      asked.push(question);
      return Boolean(options.answer);
    },
    prompt: async () => '',
  };
  const code = await main([...args, '--json', '--cwd', options.cwd ?? root], env, io);
  return { code, asked, result: JSON.parse(out.join('')) as { data: Record<string, unknown> } };
}
const read = (path: string, base = root) => readFile(join(base, path), 'utf8');
const items = (data: Record<string, unknown>) =>
  Object.fromEntries(
    (data['items'] as { element: string; state: string; action: string }[]).map((i) => [i.element, i]),
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-attr-cli-'));
  config = await mkdtemp(join(tmpdir(), 'foker-attr-cli-cfg-'));
  env = { XDG_CONFIG_HOME: config, APPDATA: config };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(config, { recursive: true, force: true });
});

describe('foker attribution', () => {
  it('preview no escribe; install, status y verify; repetir install no cambia nada', async () => {
    await writeFile(join(root, 'README.md'), '# Demo\n');
    await writeFile(join(root, 'package.json'), '{\n  "name": "demo"\n}\n');
    const preview = await cli(['attribution', 'preview']);
    expect(preview.code).toBe(0);
    expect(items(preview.result.data)['foker-file']?.action).toBe('create');
    expect(existsSync(join(root, '.foker'))).toBe(false);
    expect((await cli(['attribution', 'install', '--dry-run'])).code).toBe(0);
    expect(existsSync(join(root, 'FOKER.md'))).toBe(false);

    expect((await cli(['attribution', 'install'])).code).toBe(0);
    const status = await cli(['attribution']);
    expect(Object.values(items(status.result.data)).map((i) => i.state)).toEqual([
      'installed',
      'installed',
      'installed',
      'installed',
    ]);
    const readme = await read('README.md');
    const again = await cli(['attribution', 'install']);
    expect(Object.values(items(again.result.data)).every((i) => i.action === 'unchanged')).toBe(true);
    expect(await read('README.md')).toBe(readme);
    expect((await cli(['attribution', 'verify'])).code).toBe(0);
  });

  it('config local y global; update aplica; --set valida las claves', async () => {
    await writeFile(join(root, 'README.md'), '# Demo\n');
    await cli(['attribution', 'install']);
    expect((await cli(['attribution', 'config', '--global', '--set', 'badge.color=blue'])).code).toBe(0);
    expect(JSON.parse(await read('foker/attribution.json', config))).toEqual({ badge: { color: 'blue' } });
    // La configuración local congelada en install gana a la global.
    expect(await read('README.md')).toContain('-8A2BE2?');
    expect(
      (await cli(['attribution', 'config', '--set', 'badge.label=Powered by Foker', '--set', 'badge.color=blue'])).code,
    ).toBe(0);
    expect((await cli(['attribution', 'verify'])).code).toBe(1);
    expect((await cli(['attribution', 'update'])).code).toBe(0);
    expect(await read('README.md')).toContain(
      '[![Powered by Foker](https://img.shields.io/badge/Powered%20by%20Foker-blue',
    );
    expect((await cli(['attribution', 'config', '--set', 'colour=red'])).code).toBe(2);
    expect((await cli(['attribution', 'config', '--set', 'badge.style=neon'])).code).toBe(3);
    const shown = await cli(['attribution', 'config']);
    expect(shown.result.data['settings']).toMatchObject({ badge: { label: 'Powered by Foker', color: 'blue' } });
  });

  it('remove pide confirmación con cambios manuales; sin TTY sale con 6; --enable reactiva install', async () => {
    await writeFile(join(root, 'README.md'), '# Demo\n');
    await cli(['attribution', 'install']);
    await writeFile(join(root, 'FOKER.md'), 'Editado a mano\n');
    const blocked = await cli(['attribution', 'remove']);
    expect(blocked.code).toBe(6);
    expect(await read('FOKER.md')).toBe('Editado a mano\n');
    expect(await read('README.md')).toBe('# Demo\n');
    const asked = await cli(['attribution', 'remove'], { tty: true, answer: true });
    expect(asked.asked[0]).toContain('FOKER.md');
    expect(existsSync(join(root, 'FOKER.md'))).toBe(false);

    const disabled = await cli(['attribution', 'install']);
    expect(disabled.code).toBe(1);
    expect(existsSync(join(root, 'FOKER.md'))).toBe(false);
    expect((await cli(['attribution', 'install', '--enable'])).code).toBe(0);
    expect(existsSync(join(root, 'FOKER.md'))).toBe(true);
  });

  it('init desde plantilla aplica la atribución; en un repositorio existente sin TTY no toca nada', async () => {
    const app = join(root, 'app');
    await mkdir(app);
    execFileSync('git', ['init', '-q'], { cwd: app });
    const init = await cli(['init', '--template', 'nextjs-turbo', '--skip-spec', '--non-interactive'], { cwd: app });
    expect(init.code).toBe(0);
    expect(await read('README.md', app)).toMatch(/^# .*\n<!-- FOKER_ATTRIBUTION_START -->\n\[!\[Built with Foker\]/);
    // La plantilla trae foker.md: FOKER.md iría al mismo archivo en macOS/Windows.
    expect(existsSync(join(app, 'docs/FOKER.md'))).toBe(true);
    const pkg = JSON.parse(await read('package.json', app));
    expect(pkg.foker.framework).toBe(true);
    // MCP y hooks usan `npx --no-install foker`: la plantilla fija la CLI que la creó.
    expect(pkg.devDependencies['@foker/cli']).toMatch(/^\d+\.\d+\.\d+/);
    expect(await read('.gitignore', app)).toContain('.foker/*\n!.foker/project.json\n');
    expect(() => execFileSync('git', ['check-ignore', '-q', '.foker/project.json'], { cwd: app })).toThrow();
    execFileSync('git', ['check-ignore', '-q', '.foker/x.json'], { cwd: app });

    const existing = join(root, 'existing');
    await mkdir(existing);
    await writeFile(join(existing, 'README.md'), '# Existente\n');
    const plain = await cli(['init', '--skip-spec', '--non-interactive'], { cwd: existing });
    expect(plain.code).toBe(0);
    expect(plain.result.data['attribution']).toEqual({ skipped: 'existing-project' });
    expect(await read('README.md', existing)).toBe('# Existente\n');
    expect(existsSync(join(existing, '.foker/project.json'))).toBe(false);
  });

  it('18. Autofoker crea el proyecto con la atribución; desactivada globalmente no la aplica', async () => {
    const answers = {
      schema_version: 1,
      name: 'TareaApp',
      app_kind: 'saas',
      problem: 'Equipos pequeños pierden tareas en chats',
      requirements: { schema_version: 1, idea: 'Gestor de tareas', product: { type: 'saas' } },
    };
    await writeFile(join(config, 'answers.json'), JSON.stringify(answers));
    const plan = await cli(['autofoker', '--plan', '--answers', join(config, 'answers.json')]);
    expect(plan.code).toBe(0);
    expect(existsSync(join(root, 'FOKER.md'))).toBe(true);
    expect(JSON.parse(await read('.foker/project.json')).attribution.enabled).toBe(true);

    const other = join(root, 'other');
    await mkdir(other);
    await mkdir(join(config, 'foker'));
    await writeFile(join(config, 'foker', 'attribution.json'), '{"enabled": false}');
    const off = await cli(['autofoker', '--plan', '--answers', join(config, 'answers.json')], { cwd: other });
    expect(off.code).toBe(0);
    expect(off.result.data['attribution']).toEqual({ skipped: 'disabled' });
    expect(existsSync(join(other, 'FOKER.md'))).toBe(false);
  });

  it('/foker enruta attribution a la herramienta nativa', () => {
    expect(devCommandFile()).toContain('`attribution` or `git-sanitizer`');
  });
});
