import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { translateBusy } from '../../engine/src/vision/store.js';
import { page } from '../../engine/test/vision-images.js';
import { type IO, main } from '../src/main.js';

let root: string;

async function foker(argv: string[], json = true) {
  const chunks: string[] = [];
  const io: IO = { stdout: (t) => chunks.push(t), stderr: () => {}, isTTY: false };
  // An empty PATH: no OCR, whatever the machine has installed.
  const code = await main([...argv, ...(json ? ['--json'] : []), '--cwd', root], { PATH: '' }, io);
  const raw = chunks.join('');
  return { code, raw, out: json ? JSON.parse(raw) : null };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-vision-cli-'));
  await writeFile(join(root, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: en\n');
  await mkdir(join(root, 'design'));
  await writeFile(join(root, 'design/home.png'), page());
  await writeFile(join(root, 'design/next.png'), page(224));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('foker vision', () => {
  it('scans, shows, notes and lists', async () => {
    expect((await foker(['vision', 'list'], false)).raw).toContain('foker vision scan');
    const scan = await foker(['vision', 'scan']);
    expect(scan.code).toBe(0);
    expect(scan.out.data).toMatchObject({ total: 2, ocr: 'unavailable' });
    const note = ['vision', 'note', 'design/home.png', '--kind', 'ui', '--host', 'gemini', '--text', 'Landing page'];
    expect((await foker(note)).code).toBe(0);
    const show = await foker(['vision', 'show', 'design/home.png', '--for', 'qa'], false);
    expect(show.raw).toContain('note: current (ui by gemini)');
    expect(show.raw).toMatch(/~\d+ tokens \(estimated; brief \d+, standard \d+, full \d+\)/);
    const json = await foker(['vision', 'show', 'design/home.png', '--detail', 'brief']);
    expect(json.out.data).toMatchObject({ note: 'current', detail: 'brief' });
    expect(json.out.data.estimated_tokens.brief).toBeGreaterThan(0);
    expect((await foker(['vision', 'list'])).out.data.images).toHaveLength(2);
  });

  it('prints no control characters from file names, names failed files and follows --detail', async () => {
    const name = 'a\u001b[2J\nb.png';
    await writeFile(join(root, name), page(), {}).catch(() => undefined);
    await writeFile(join(root, 'broken.png'), 'nope');
    const scan = await foker(['vision', 'scan'], false);
    expect(scan.raw).toContain('broken.png: ');
    const shown = await foker(['vision', 'show', 'design/home.png'], false);
    for (const raw of [scan.raw, shown.raw, (await foker(['vision', 'list'], false)).raw]) {
      expect(raw).not.toContain('\u001b');
      expect(raw.split('\n')).not.toContain('b.png');
    }
    const missing = await foker(['vision', 'show', 'x\u001b[31m.png']);
    expect(missing.out.errors[0].message).not.toContain('\u001b');

    const show = async (detail: string, extra: string[] = []) =>
      (await foker(['vision', 'show', 'design/home.png', '--detail', detail, ...extra])).out.data;
    const [brief, standard, full] = [await show('brief'), await show('standard'), await show('full')];
    expect(brief.blocks).toBeUndefined();
    expect(standard.blocks.length).toBeGreaterThan(0);
    expect(standard.dhash).toBeUndefined();
    expect(full.dhash).toMatch(/^[0-9a-f]{16}$/);
    const qa = await foker(['vision', 'show', 'design/home.png', '--for', 'qa'], false);
    expect(qa.raw).toContain('validate: foker vision compare design/home.png');
    expect(shown.raw).not.toContain('validate:');
  });

  it('exits 1 when the comparison fails and writes the diff', async () => {
    const same = await foker(['vision', 'compare', 'design/home.png', 'design/home.png']);
    expect(same.code).toBe(0);
    const diff = await foker(['vision', 'compare', 'design/home.png', 'design/next.png', '--diff', 'd.png'], false);
    expect(diff.code).toBe(1);
    expect(diff.raw).toContain('Comparison FAILED');
    expect((await readFile(join(root, 'd.png'))).subarray(1, 4).toString()).toBe('PNG');
    const loose = ['vision', 'compare', 'design/home.png', 'design/next.png', '--threshold', '0.5'];
    expect((await foker(loose)).code).toBe(0);
  });

  it('rejects invalid input with stable codes', async () => {
    for (const argv of [
      ['vision', 'show'],
      ['vision', 'show', 'missing.png'],
      ['vision', 'show', 'design/home.png', '--detail', 'huge'],
      ['vision', 'show', 'design/home.png', '--region', '1,2,3'],
      ['vision', 'note', 'design/home.png', '--text', 'x', '--host', 'codex'],
      ['vision', 'compare', 'design/home.png'],
      ['vision', 'compare', 'design/home.png', 'design/next.png', '--threshold', '2'],
    ]) {
      const result = await foker(argv);
      expect(result.out.errors?.[0]?.code, argv.join(' ')).toBe('FKR-INP-001');
    }
  });
});

describe('foker vision in Spanish', () => {
  it('translates the busy index error', () => {
    expect(translateBusy(new Error('Vision index busy (pid 1)'))).toMatchObject({
      es: 'Índice visual ocupado (pid 1)',
    });
  });

  it('writes labels and errors in the project language', async () => {
    await writeFile(join(root, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: es\n');
    await foker(['vision', 'scan']);
    const show = await foker(['vision', 'show', 'design/home.png', '--for', 'qa'], false);
    for (const label of ['colores: ', 'nota: ninguna', 'fondo: ', 'bloques (', 'validar: ', 'estimado'])
      expect(show.raw).toContain(label);
    expect(show.raw).toContain('la ruta indica design-reference');
    const diff = await foker(['vision', 'compare', 'design/home.png', 'design/next.png'], false);
    expect(diff.raw).toContain('tamaño: ');
    expect(diff.raw).toContain('cambiado: ');
    const missing = await foker(['vision', 'show', 'missing.png']);
    expect(missing.out.errors[0].message).toContain('no existe el archivo');
    const bad = await foker(['vision', 'show', 'design/home.png', '--region', '1,2,3']);
    expect(bad.out.errors[0].message).toContain('ancho,alto');
  });
});
