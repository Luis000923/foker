#!/usr/bin/env node
// FKR-080: the release batch that `release.yml` publishes to npm. Unlike pack-local (one host platform), it packs
// @foker/core with every published platform package, from the addons built by the CI matrix, plus the other
// workspace packages with `workspace:*` resolved to exact versions. No network, no lifecycle scripts.
//
//   node scripts/release-pack.mjs --check-version X.Y.Z
//   node scripts/release-pack.mjs --binaries <dir with .node files> --out <dir>
//
// `--check-version` exits 1 unless every published package (and the root manifest) has exactly that version.
// The batch writes the tarballs, `publish-order.txt` (one tarball per line, dependencies first) and `SHA256SUMS.txt`.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyLegal, distTag, PLATFORMS, pack, packRelease, root } from './native-pack.mjs';

/** Publish order: each package after the ones it depends on (docs/development.md). `core` stands for the platform
 * packages followed by @foker/core itself. */
export const PUBLISH_ORDER = [
  'schemas',
  'core',
  'policy',
  'integrations',
  'engine',
  'mcp',
  'autofoker',
  'devcmd',
  'cli',
  'install',
];

/** @param {string} path */
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** @param {string} dir */
const manifest = (dir) => JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));

/** Names of every package that a release publishes, in publish order. */
export function releasePackageNames() {
  return PUBLISH_ORDER.flatMap((dir) =>
    dir === 'core'
      ? [...Object.values(PLATFORMS).map((platform) => `@foker/core-${platform}`), manifest('core').name]
      : [manifest(dir).name],
  );
}

/** Mismatched versions against `expected`, as `name@version` strings. Empty when everything matches.
 * @param {string} expected */
export function versionMismatches(expected) {
  const found = [
    ['foker-monorepo', JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version],
    ...PUBLISH_ORDER.map((dir) => [manifest(dir).name, manifest(dir).version]),
  ];
  return found.filter(([, version]) => version !== expected).map(([name, version]) => `${name}@${version}`);
}

/**
 * @param {string} binariesDir
 * @param {string} out
 * @returns {string[]} tarballs in publish order
 */
export function releasePack(binariesDir, out) {
  out = resolve(out);
  mkdirSync(out, { recursive: true });
  const others = PUBLISH_ORDER.filter((dir) => dir !== 'core');
  const manifests = Object.fromEntries(PUBLISH_ORDER.map((dir) => [dir, manifest(dir)]));
  const versions = Object.fromEntries(Object.values(manifests).map((pkg) => [pkg.name, pkg.version]));
  /** @type {Record<string, string>} */
  const tarballs = {};
  const work = mkdtempSync(join(tmpdir(), 'foker-release-pack-'));
  try {
    for (const dir of others) {
      const source = join(root, 'packages', dir);
      const stage = join(work, dir);
      const pkg = structuredClone(manifests[dir]);
      if (!existsSync(join(source, 'dist', 'index.js')))
        throw new Error(`missing ${source}/dist: build TypeScript before packing`);
      mkdirSync(stage);
      for (const file of pkg.files) {
        // A negated entry (`!dist/x.*`) excludes files: npm pack applies it to the staged copy.
        if (file.startsWith('!')) continue;
        if (!existsSync(join(source, file))) throw new Error(`missing artifact ${source}/${file}`);
        cpSync(join(source, file), join(stage, file), { recursive: true });
      }
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const [name, version] of Object.entries(pkg[section] ?? {})) {
          if (typeof version !== 'string' || !version.startsWith('workspace:')) continue;
          if (version !== 'workspace:*' || !versions[name])
            throw new Error(`unresolvable workspace dependency: ${name}@${version}`);
          pkg[section][name] = versions[name];
        }
      }
      // Manifests declare `beta`; a stable version goes to `latest`, a prerelease to its own identifier.
      pkg.publishConfig = { ...pkg.publishConfig, tag: distTag(pkg.version) };
      writeFileSync(join(stage, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
      copyLegal(stage);
      tarballs[dir] = pack(stage, out);
    }
    // Platform packages first, @foker/core last (packRelease returns them in that order).
    const core = packRelease(binariesDir, out);
    rmSync(join(out, '.npm-cache'), { recursive: true, force: true });
    const ordered = PUBLISH_ORDER.flatMap((dir) => (dir === 'core' ? core : [/** @type {string} */ (tarballs[dir])]));
    writeFileSync(join(out, 'publish-order.txt'), `${ordered.join('\n')}\n`);
    const sums = ordered
      .map((file) => `${sha256(join(out, file))}  ${file}`)
      .sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
    writeFileSync(join(out, 'SHA256SUMS.txt'), `${sums.join('\n')}\n`);
    return ordered;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const expected = option('--check-version');
    if (args.length === 2 && expected) {
      const wrong = versionMismatches(expected);
      if (wrong.length) throw new Error(`versions do not match ${expected}: ${wrong.join(', ')}`);
      console.log(`all packages at ${expected}: ${releasePackageNames().join(' ')}`);
    } else if (args.length === 4 && option('--binaries') && option('--out')) {
      for (const tarball of releasePack(
        /** @type {string} */ (option('--binaries')),
        /** @type {string} */ (option('--out')),
      ))
        console.log(tarball);
    } else {
      throw new Error(
        'usage: node scripts/release-pack.mjs --check-version X.Y.Z | --binaries <dir with .node> --out <dir>',
      );
    }
  } catch (error) {
    console.error(`release pack failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
