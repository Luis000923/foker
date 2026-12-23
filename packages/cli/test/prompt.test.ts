import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-cli-prompt-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function cli(args: string[], stdin?: string) {
  let out = '';
  const code = await main(
    [...args, '--cwd', root],
    {},
    {
      isTTY: false,
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        out += s;
      },
      ...(stdin === undefined ? {} : { stdin: async () => stdin }),
    },
  );
  return { code, out };
}
const json = (out: string) => JSON.parse(out) as { data: Record<string, never> };

describe('foker prompt', () => {
  it('prints a Markdown brief and writes nothing', async () => {
    const result = await cli(['prompt', 'Add a login page']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('## Tareas');
    expect(existsSync(join(root, '.foker'))).toBe(false);
  });

  it('follows the configured language', async () => {
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: en\n');
    expect((await cli(['prompt', 'Add a page'])).out).toContain('## Tasks');
  });

  it('reads the request from stdin and from a file', async () => {
    expect((await cli(['prompt', '-', '--json'], 'Add a page\n')).out).toContain('"original":"Add a page"');
    writeFileSync(join(root, 'request.txt'), 'Add a form');
    expect((await cli(['prompt', '--file', 'request.txt', '--json'])).out).toContain('"original":"Add a form"');
  });

  it('refuses missing, double, linked, oversized and malformed input', async () => {
    writeFileSync(join(root, 'big.txt'), 'a'.repeat(20_000));
    mkdirSync(join(root, 'folder'));
    for (const args of [
      ['prompt'],
      ['prompt', 'x', '--file', 'big.txt'],
      ['prompt', '--file', 'big.txt'],
      ['prompt', '--file', 'folder'],
      ['prompt', '--file', 'absent'],
      ['prompt', 'add a page', '--answer', 'broken'],
      ['prompt', 'add a page', '--answer', 'unknown=1'],
    ])
      expect((await cli(args)).code, args.join(' ')).toBe(2);
    if (process.platform !== 'win32') {
      writeFileSync(join(root, 'target.txt'), 'Add a page');
      symlinkSync(join(root, 'target.txt'), join(root, 'link.txt'));
      expect((await cli(['prompt', '--file', 'link.txt'])).code).toBe(2);
    }
  });

  it('adds tasks only when the brief is ready', async () => {
    const blocked = await cli(['prompt', 'add payments', '--tasks']);
    expect(blocked.code).toBe(6);
    expect(existsSync(join(root, '.foker/autofoker/state.json'))).toBe(false);
    const done = await cli([
      'prompt',
      'add payments and write tests',
      '--tasks',
      '--answer',
      'payment=Stripe',
      '--json',
    ]);
    expect(done.code).toBe(0);
    expect(json(done.out).data).toMatchObject({ backlog: { order: ['U01', 'U02'] } });
    const state = JSON.parse(readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8')) as {
      items: { id: string; skills: string[]; deps: string[] }[];
    };
    expect(state.items[1]).toMatchObject({ id: 'U02', deps: ['U01'] });
    expect(state.items[0]?.skills.length).toBeGreaterThan(0);
  });

  it('sends a new product to the planning flow instead of the backlog', async () => {
    const result = await cli(['prompt', 'I want an app for my bakery', '--tasks']);
    expect(result.code).toBe(6);
    expect(existsSync(join(root, '.foker/autofoker/state.json'))).toBe(false);
  });

  it('does not write with --dry-run', async () => {
    expect((await cli(['prompt', 'add a page', '--tasks', '--dry-run'])).code).toBe(0);
    expect(existsSync(join(root, '.foker/autofoker/state.json'))).toBe(false);
  });

  it('gives autofoker --tasks items their skills', async () => {
    expect((await cli(['autofoker', '--tasks', 'Add a login page', '--json'])).code).toBe(0);
    const state = JSON.parse(readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8')) as {
      items: { skills: string[] }[];
    };
    expect(state.items[0]?.skills).toContain('secure-form');
  });

  it('warns about unknown skills in a tasks file instead of failing', async () => {
    writeFileSync(join(root, 'tasks.yaml'), '- title: Add a login page\n  skills: [ghost, "Not Valid"]\n');
    const result = await cli(['autofoker', '--tasks-file', 'tasks.yaml', '--json']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('ghost');
  });

  it('refuses a binary file', async () => {
    writeFileSync(join(root, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(join(root, 'latin.dat'), Buffer.from([0xff, 0xfe, 0x61]));
    for (const file of ['bin.dat', 'latin.dat']) expect((await cli(['prompt', '--file', file])).code).toBe(2);
  });

  it('says which questions take an answer', async () => {
    const result = await cli(['prompt', 'add payments', '--answer', 'action=x']);
    expect(result.code).toBe(2);
    expect(result.out).toContain('payment');
  });
});
