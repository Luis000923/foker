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
// Both compilers apply the last prefix that matches: from the most general to the most specific.
const prefixes = [
  [homedir(), '/home/user'],
  [cargoHome, '/cargo'],
  [root, '/foker'],
];
const plain = !prefixes.some(([from]) => /\s/.test(from ?? ''));
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env };
/** Adds options to a variable that is split at spaces, after what it already holds. */
const append = (/** @type {string} */ name, /** @type {string[]} */ options) => {
  env[name] = [process.env[name], ...options].filter(Boolean).join(' ');
};
const remap = prefixes.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
// cargo reads one source of flags only: CARGO_ENCODED_RUSTFLAGS, else RUSTFLAGS, else those of the target, which it
// joins with the `target.*.rustflags` of any configuration file. The remap joins the source already in use, so a
// linker chosen by the person, or the flags napi adds on musl, stay in force.
if (env['CARGO_ENCODED_RUSTFLAGS'])
  env['CARGO_ENCODED_RUSTFLAGS'] = [env['CARGO_ENCODED_RUSTFLAGS'], ...remap].join('\x1f');
else if (plain && env['RUSTFLAGS']) append('RUSTFLAGS', remap);
else if (plain) {
  const host = /^host: (\S+)$/m.exec(execFileSync('rustc', ['-vV'], { cwd: root, encoding: 'utf8' }))?.[1] ?? '';
  append(`CARGO_TARGET_${host.toUpperCase().replace(/[-.]/g, '_')}_RUSTFLAGS`, remap);
}
// tree-sitter is C, and its assertions name the file as well. MSVC has no such option, and `CFLAGS` is split at
// spaces: there the paths stay, and `scripts/check-packages.mjs` reports them.
if (process.platform !== 'win32' && plain)
  append(
    'CFLAGS',
    prefixes.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`),
  );
const args =
  'exec napi build --platform --release --manifest-path ../../crates/foker-napi/Cargo.toml --output-dir . --js binding.cjs --dts binding.d.cts --js-package-name @foker/core';
execFileSync('pnpm', args.split(' '), {
  cwd: join(root, 'packages', 'core'),
  env,
  stdio: 'inherit',
  // pnpm is a .cmd file on Windows; every argument is a constant of this file.
  shell: process.platform === 'win32',
});
