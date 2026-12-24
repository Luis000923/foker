#!/usr/bin/env node
// Builds the addon of this computer for `pnpm build:native`. rustc writes the source path of every dependency into
// the panic messages of the binary; the prefixes of this computer are replaced, so an addon that is packed and
// shared does not carry the name of the person who built it.
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cargoHome = process.env['CARGO_HOME'] ?? join(homedir(), '.cargo');
const inherited = process.env['CARGO_ENCODED_RUSTFLAGS']?.split('\x1f') ?? process.env['RUSTFLAGS']?.split(/\s+/) ?? [];
// Both compilers apply the last prefix that matches: from the most general to the most specific.
const prefixes = [
  [homedir(), '/home/user'],
  [cargoHome, '/cargo'],
  [root, '/foker'],
];
const remap = prefixes.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...inherited.filter(Boolean), ...remap].join('\x1f') };
// tree-sitter is C, and its assertions name the file as well. MSVC has no such option, and `CFLAGS` is split at
// spaces: there the paths stay, and `scripts/check-packages.mjs` reports them.
if (process.platform !== 'win32' && !prefixes.some(([from]) => /\s/.test(from ?? '')))
  env['CFLAGS'] = [process.env['CFLAGS'], ...prefixes.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`)]
    .filter(Boolean)
    .join(' ');
const args =
  'exec napi build --platform --release --manifest-path ../../crates/foker-napi/Cargo.toml --output-dir . --js binding.cjs --dts binding.d.cts --js-package-name @foker/core';
execFileSync('pnpm', args.split(' '), {
  cwd: join(root, 'packages', 'core'),
  env,
  stdio: 'inherit',
  // pnpm is a .cmd file on Windows; every argument is a constant of this file.
  shell: process.platform === 'win32',
});
