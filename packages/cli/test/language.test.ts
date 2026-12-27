import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import { loadConfig } from '@foker/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  conflictFailure,
  LANGUAGE_PROMPT,
  MAX_CONFIG_BYTES,
  readSavedLanguage,
  syncOrRestore,
} from '../src/commands/language.js';
import { applyUiLanguage } from '../src/commands/ui-language.js';
import { type IO, main } from '../src/main.js';

/** IO simulado: `answers` alimenta prompt() en orden; `null` simula Ctrl+C. */
function io(options: { tty?: boolean; answers?: (string | null)[] } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...(options.answers ?? [])];
  const asked: string[] = [];
  const value: IO = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    isTTY: options.tty ?? false,
    prompt: async (message) => {
      asked.push(message);
      const next = queue.shift();
      if (next === null) throw new FokerError('FKR-INP-001', 'Entrevista cancelada; no se escribió ningún archivo.');
      return next ?? '';
    },
  };
  return { io: value, out, err, asked };
}
const QUIET = ['--skip-spec', '--skip-attribution', '--skip-git-hooks', '--targets', 'claude-code,codex'];
const read = (root: string, path: string) => readFile(join(root, path), 'utf8');
const settings = async (root: string) => JSON.parse(await read(root, '.claude/settings.json'));

describe('idioma del proyecto (init, language, sync)', () => {
  let base: string;
  let repo: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'foker-lang-'));
    repo = join(base, 'repo');
    await mkdir(repo);
    await writeFile(join(repo, 'package.json'), '{"name":"repo"}');
  });

  it('primera ejecución interactiva: muestra el selector exacto y guarda la elección (1 → es, 2 → en)', async () => {
    const tty = io({ tty: true, answers: ['2'] });
    expect(await main(['init', '--cwd', repo, ...QUIET], {}, tty.io)).toBe(0);
    expect(tty.asked).toEqual([LANGUAGE_PROMPT]);
    expect(LANGUAGE_PROMPT).toContain(
      'Selecciona tu idioma preferido / Select your preferred language\n1. Español\n2. English',
    );
    expect(await read(repo, 'foker.config.yaml')).toMatch(/\n {2}language: en\n/);
    expect((await settings(repo)).language).toBe('english');
    expect(await read(repo, 'AGENTS.md')).toContain('Communicate with the user in English');
    expect(tty.out.join('')).toContain('Next:');

    const other = join(base, 'other');
    await mkdir(other);
    const es = io({ tty: true, answers: ['x', '1'] });
    expect(await main(['init', '--cwd', other, ...QUIET], {}, es.io)).toBe(0);
    expect(es.asked).toHaveLength(2); // una respuesta inválida repite la pregunta
    expect((await settings(other)).language).toBe('spanish');
    // Aislamiento: cada proyecto conserva su idioma.
    expect((await settings(repo)).language).toBe('english');
  });

  it('CI o sin TTY nunca pregunta ni fija idioma: salida igual a la anterior', async () => {
    const ci = io({ tty: true, answers: [] });
    expect(await main(['init', '--ci', '--cwd', repo, ...QUIET], { CI: 'true' }, ci.io)).toBe(0);
    expect(ci.asked).toEqual([]);
    expect(await read(repo, 'foker.config.yaml')).not.toContain('language');
    expect((await settings(repo)).language).toBeUndefined();
    expect(await read(repo, 'AGENTS.md')).not.toMatch(/Comunícate|Communicate/);
    const pipe = join(base, 'pipe');
    await mkdir(pipe);
    const noTty = io({ tty: false, answers: [] });
    expect(await main(['init', '--cwd', pipe, ...QUIET], {}, noTty.io)).toBe(0);
    expect(noTty.asked).toEqual([]);
  });

  it('valor inválido y cancelación no escriben nada', async () => {
    const bad = io();
    expect(await main(['init', '--language', 'fr', '--cwd', repo, ...QUIET], {}, bad.io)).toBe(2);
    expect(bad.err.join('')).toContain('Idioma no válido');
    expect(await readdir(repo)).toEqual(['package.json']);
    const cancel = io({ tty: true, answers: [null] });
    expect(await main(['init', '--cwd', repo, ...QUIET], {}, cancel.io)).toBe(2);
    expect(await readdir(repo)).toEqual(['package.json']);
  });

  it('precedencia: opción > guardado > selector; init --force y sync conservan la elección y claves ajenas', async () => {
    expect(await main(['init', '--language', 'es', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0);
    await writeFile(
      join(repo, '.claude/settings.json'),
      JSON.stringify({ ...(await settings(repo)), model: 'propio' }, null, 2),
    );
    // Guardado gana al selector: --force en TTY no pregunta.
    const again = io({ tty: true, answers: ['2'] });
    expect(await main(['init', '--force', '--cwd', repo, ...QUIET], {}, again.io)).toBe(0);
    expect(again.asked).toEqual([]);
    expect(await read(repo, 'foker.config.yaml')).toContain('language: es');
    // La opción explícita gana al guardado.
    expect(await main(['init', '--force', '--language', 'en', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0);
    expect((await settings(repo)).language).toBe('english');
    expect((await settings(repo)).model).toBe('propio');
    expect(await main(['sync', '--check', '--cwd', repo], {}, io().io)).toBe(0);
  });

  it('foker language cambia en ambas direcciones, conserva comentarios y es idempotente', async () => {
    expect(await main(['init', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0); // proyecto «anterior»
    const shown = io();
    expect(await main(['language', '--json', '--cwd', repo], {}, shown.io)).toBe(0);
    expect(JSON.parse(shown.out.join('')).data).toEqual({ language: null, source: 'default' });
    await writeFile(join(repo, 'foker.config.yaml'), `${await read(repo, 'foker.config.yaml')}# nota del usuario\n`);

    expect(await main(['language', 'EN', '--project', '--cwd', repo], {}, io().io)).toBe(0);
    expect(await read(repo, 'foker.config.yaml')).toContain('# nota del usuario');
    expect((await settings(repo)).language).toBe('english');
    expect(await read(repo, 'AGENTS.md')).toContain('Communicate with the user in English');

    expect(await main(['language', 'es', '--project', '--cwd', repo], {}, io().io)).toBe(0);
    expect((await settings(repo)).language).toBe('spanish');
    expect(await read(repo, 'AGENTS.md')).toContain('Comunícate con el usuario en español');
    expect(await read(repo, 'AGENTS.md')).not.toContain('Communicate');

    const same = io();
    expect(await main(['language', 'es', '--project', '--json', '--cwd', repo], {}, same.io)).toBe(0);
    expect(JSON.parse(same.out.join('')).data).toMatchObject({ changed: false, synced: [] });
    expect(await main(['sync', '--check', '--cwd', repo], {}, io().io)).toBe(0);

    const before = await read(repo, 'foker.config.yaml');
    expect(await main(['language', 'de', '--project', '--cwd', repo], {}, io().io)).toBe(2);
    expect(await read(repo, 'foker.config.yaml')).toBe(before);
    expect(await main(['language', '--select', '--cwd', repo], {}, io().io)).toBe(2); // sin TTY
  });

  it('un conflicto de sync no cambia el idioma guardado', async () => {
    expect(await main(['init', '--language', 'es', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0);
    const edited = { ...(await settings(repo)), language: 'french' };
    await writeFile(join(repo, '.claude/settings.json'), JSON.stringify(edited, null, 2));
    const before = await read(repo, 'foker.config.yaml');
    expect(await main(['language', 'en', '--project', '--cwd', repo], {}, io().io)).toBe(1);
    expect(await read(repo, 'foker.config.yaml')).toBe(before);
    expect((await settings(repo)).language).toBe('french');
  });

  it('--non-interactive en TTY no pregunta; --dry-run no escribe; --select con idioma se rechaza', async () => {
    const tty = io({ tty: true, answers: ['2'] });
    expect(await main(['init', '--non-interactive', '--cwd', repo, ...QUIET], {}, tty.io)).toBe(0);
    expect(tty.asked).toEqual([]);
    const config = await read(repo, 'foker.config.yaml');
    const settingsText = await read(repo, '.claude/settings.json');
    expect(await main(['language', 'en', '--project', '--dry-run', '--cwd', repo], {}, io().io)).toBe(0);
    expect(await read(repo, 'foker.config.yaml')).toBe(config);
    expect(await read(repo, '.claude/settings.json')).toBe(settingsText);
    expect(await main(['language', 'en', '--project', '--select', '--cwd', repo], {}, io({ tty: true }).io)).toBe(2);
    expect(await read(repo, 'foker.config.yaml')).toBe(config);
  });

  it('--config con ruta propia y el idioma no altera el hash de comandos de trust', async () => {
    expect(await main(['init', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0);
    await mkdir(join(repo, 'conf'));
    await writeFile(join(repo, 'conf/foker.yaml'), await read(repo, 'foker.config.yaml'));
    const before = (await loadConfig(repo, { configPath: 'conf/foker.yaml' })).commandsHash;
    expect(await main(['language', 'en', '--project', '--config', 'conf/foker.yaml', '--cwd', repo], {}, io().io)).toBe(
      0,
    );
    expect(await read(repo, 'conf/foker.yaml')).toContain('language: en');
    expect(await read(repo, 'foker.config.yaml')).not.toContain('language');
    expect((await loadConfig(repo, { configPath: 'conf/foker.yaml' })).commandsHash).toBe(before);
  });

  it('init --force avisa si el idioma guardado no es válido o el YAML no se lee', async () => {
    expect(await main(['init', '--cwd', repo, ...QUIET], {}, io().io)).toBe(0);
    await writeFile(
      join(repo, 'foker.config.yaml'),
      (await read(repo, 'foker.config.yaml')).replace('integrations:\n', 'integrations:\n  language: fr\n'),
    );
    const out = io();
    expect(await main(['init', '--force', '--json', '--cwd', repo, ...QUIET], {}, out.io)).toBe(0);
    const warnings = JSON.parse(out.out.join(''))
      .warnings.map((w: { message: string }) => w.message)
      .join('\n');
    expect(warnings).toContain('Idioma guardado no válido');
    await writeFile(join(repo, 'foker.config.yaml'), 'integrations: [\n');
    const broken = io();
    expect(await main(['init', '--force', '--json', '--cwd', repo, ...QUIET], {}, broken.io)).toBe(0);
    expect(
      JSON.parse(broken.out.join(''))
        .warnings.map((w: { message: string }) => w.message)
        .join('\n'),
    ).toContain('YAML inválido');
  });

  it('sin foker.config.yaml indica cómo inicializar', async () => {
    const out = io();
    expect(await main(['language', 'es', '--cwd', repo], {}, out.io)).not.toBe(0);
    expect(existsSync(join(repo, 'foker.config.yaml'))).toBe(false);
  });
});

describe('foker language without --project', () => {
  const setup = async (...more: string[]) => {
    const repo = join(await mkdtemp(join(tmpdir(), 'foker-mine-')), 'repo');
    await mkdir(repo);
    await writeFile(join(repo, 'package.json'), '{"name":"repo"}');
    expect(await main(['init', '--cwd', repo, ...QUIET, ...more], {}, io().io)).toBe(0);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.test', 'add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'start');
    const language = async (...args: string[]) => {
      const seen = io();
      const code = await main(['language', ...args, '--json', '--cwd', repo], {}, seen.io);
      return { code, ...JSON.parse(seen.out.join('')) };
    };
    return { repo, git, language };
  };

  it('is a preference of the person: es, en, es again and repeated leave nothing to commit', async () => {
    const { repo, git, language } = await setup();
    // Work of the person that is not committed stays as it is.
    await writeFile(join(repo, 'package.json'), '{"name":"mine"}');
    await writeFile(join(repo, 'foker.config.yaml'), `${await read(repo, 'foker.config.yaml')}# mine\n`);
    const before = git('status', '--porcelain');
    const config = await read(repo, 'foker.config.yaml');
    for (const [value, changed] of [
      ['es', true],
      ['en', true],
      ['es', true],
      ['es', false],
    ] as const) {
      const set = await language(value);
      expect(set).toMatchObject({ code: 0, data: { language: value, changed, scope: 'personal' }, warnings: [] });
      expect((await language()).data).toEqual({ language: value, source: 'personal' });
      expect(git('status', '--porcelain')).toBe(before);
    }
    expect(await read(repo, 'foker.config.yaml')).toBe(config);
    expect(await main(['sync', '--check', '--cwd', repo], {}, io().io)).toBe(0);
  });

  it('is above the language of the project, says so, and a dry run writes nothing', async () => {
    const { repo, git, language } = await setup('--language', 'es');
    await language('en', '--dry-run');
    expect((await language()).data).toEqual({ language: 'es', source: 'saved' });
    const set = await language('en');
    expect(set.warnings[0].message).toContain('--project');
    expect((await language()).data).toEqual({ language: 'en', source: 'personal', project: 'es' });
    expect(await applyUiLanguage(repo)).toBe('en');
    expect(git('status', '--porcelain')).toBe('');
    // The project changes for everybody, and the choice of the person stays above it.
    expect((await language('es', '--project')).warnings[0].message).toContain('foker language es');
    // A file that somebody broke is no choice, never an error.
    await writeFile(join(repo, '.foker/personal.json'), '{"language":"fr"');
    expect(await applyUiLanguage(repo)).toBe('es');
  });
});

describe('language: conflict after preview and unsafe config reads', () => {
  const conflict = { path: '.claude/settings.json', reason: 'edited by hand' };
  const planWith = (conflicts: unknown[]) => ({ plan: { conflicts, writes: [] }, applied: false }) as never;

  it('restores the previous config and fails when the real sync reports conflicts', async () => {
    let restored = 0;
    const { conflicted, result } = await syncOrRestore(
      async () => planWith([conflict]),
      async () => {
        restored++;
      },
    );
    expect(conflicted).toBe(true);
    expect(restored).toBe(1);
    const failure = conflictFailure(result.plan.conflicts, 'es', 'en');
    expect(failure.exitCode).toBe(1);
    expect(failure.errors).toEqual([
      { code: 'FKR-SYN-001', message: '.claude/settings.json: edited by hand', hint: expect.any(String) },
    ]);
  });

  it('keeps the config without conflicts; fails on conflicts in any mode; restores and rethrows on a crash', async () => {
    let restored = 0;
    const restore = async () => {
      restored++;
    };
    expect((await syncOrRestore(async () => planWith([]), restore)).conflicted).toBe(false);
    expect(restored).toBe(0);
    // A conflict found by the real sync is a failure even when nothing was written (dry-run): restore is a no-op there.
    expect((await syncOrRestore(async () => planWith([conflict]), restore)).conflicted).toBe(true);
    expect(restored).toBe(1);
    restored = 0;
    await expect(
      syncOrRestore(async () => {
        throw new Error('boom');
      }, restore),
    ).rejects.toThrow('boom');
    expect(restored).toBe(1);
  });

  describe('readSavedLanguage', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'foker-lang-read-'));
    });

    it('reads a regular config', async () => {
      const file = join(dir, 'foker.config.yaml');
      await writeFile(file, 'integrations:\n  language: en\n');
      expect(await readSavedLanguage(file)).toEqual({ language: 'en' });
    });

    it.skipIf(process.platform === 'win32')('reports a problem for a symlinked config', async () => {
      const target = join(dir, 'real.yaml');
      await writeFile(target, 'integrations:\n  language: en\n');
      const link = join(dir, 'foker.config.yaml');
      await symlink(target, link);
      const saved = await readSavedLanguage(link);
      expect(saved.language).toBeUndefined();
      expect(saved.problem).toContain('enlace simbólico');
    });

    it('reports a problem for an oversize config', async () => {
      const file = join(dir, 'foker.config.yaml');
      await writeFile(file, `# ${'x'.repeat(MAX_CONFIG_BYTES)}\nintegrations:\n  language: en\n`);
      const saved = await readSavedLanguage(file);
      expect(saved.language).toBeUndefined();
      expect(saved.problem).toContain('supera');
    });

    it('reports a problem for a directory', async () => {
      const saved = await readSavedLanguage(dir);
      expect(saved.language).toBeUndefined();
      expect(saved.problem).toBeTruthy();
    });
  });
});
