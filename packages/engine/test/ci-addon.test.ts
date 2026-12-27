import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { open, seal } from '../../../scripts/ci-addon.mjs';

const core = fileURLToPath(new URL('../../core/', import.meta.url));
const addon = readdirSync(core).find((name) => name.endsWith('.node')) as string;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A sealed copy of the real addon, and an empty package that would receive it. */
function sealed() {
  const root = mkdtempSync(join(tmpdir(), 'foker-ci-addon-'));
  dirs.push(root);
  const places = { copy: join(root, 'copy'), core: join(root, 'core') };
  mkdirSync(places.core);
  copyFileSync(join(core, 'package.json'), join(places.core, 'package.json'));
  copyFileSync(join(core, addon), join(places.core, addon));
  seal('key', places);
  rmSync(join(places.core, addon));
  return { places, file: join(places.copy, addon), placed: join(places.core, addon) };
}
const edit = (path: string, change: (seal: Record<string, unknown>) => void) => {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  change(value);
  writeFileSync(path, JSON.stringify(value));
};

describe('addon restored from the cache of CI', () => {
  it('uses an intact copy', () => {
    const { places, placed } = sealed();
    expect(open('key', places)).toBe('');
    expect(readFileSync(placed).equals(readFileSync(join(core, addon)))).toBe(true);
  });

  type Sealed = ReturnType<typeof sealed>;
  const damaged: [string, (s: Sealed) => void, string][] = [
    ['nothing was restored', (s) => rmSync(s.places.copy, { recursive: true }), 'incomplete copy'],
    ['the seal is missing', (s) => rmSync(join(s.places.copy, 'seal.json')), 'incomplete copy'],
    ['the seal is cut', (s) => writeFileSync(join(s.places.copy, 'seal.json'), '{"key":'), 'unreadable copy'],
    ['the addon is missing', (s) => rmSync(s.file), 'unexpected files'],
    ['the addon is cut', (s) => writeFileSync(s.file, readFileSync(s.file).subarray(0, 4096)), 'damaged addon'],
    [
      'one byte changed',
      (s) => {
        const bytes = readFileSync(s.file);
        bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 1;
        writeFileSync(s.file, bytes);
      },
      'damaged addon',
    ],
    ['another key', (s) => edit(join(s.places.copy, 'seal.json'), (v) => (v['key'] = 'old')), 'saved for another key'],
    [
      'another processor',
      (s) => edit(join(s.places.copy, 'seal.json'), (v) => (v['platform'] = 'linux-riscv64')),
      'saved for "linux-riscv64"',
    ],
    [
      'the loader would not find the name',
      (s) => {
        const name = addon.replace('foker-core', 'other');
        renameSync(s.file, join(s.places.copy, name));
        edit(join(s.places.copy, 'seal.json'), (v) => (v['file'] = name));
      },
      'unexpected files',
    ],
    ['a second addon', (s) => writeFileSync(join(s.places.copy, 'other.node'), ''), 'unexpected files'],
  ];
  it.each(damaged)('compiles when %s', (_name, damage, reason) => {
    const s = sealed();
    damage(s);
    // An addon already in place must not survive either: the workflow is going to compile.
    writeFileSync(s.placed, 'old');
    expect(open('key', s.places)).toBe(reason);
    expect(existsSync(s.placed)).toBe(false);
    expect(existsSync(s.places.copy)).toBe(false);
  });

  it('compiles when an addon with a valid digest does not load or has another version', () => {
    const s = sealed();
    writeFileSync(join(s.places.core, addon), 'not a library');
    seal('key', s.places);
    expect(open('key', s.places)).toMatch(/does not load/);
    const other = sealed();
    expect(open('key', { ...other.places, version: '0.0.0' })).toMatch(/another version/);
  });
});
