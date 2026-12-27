// Native addon kept in the cache of GitHub Actions: `seal` prepares the copy that is saved, `open` checks a restored
// copy and puts it in place.
//
// Usage: node scripts/ci-addon.mjs seal|open <key>
//
// The copy is target/ci-addon/: the addon and seal.json (key, platform, size and sha256). `open` uses it only when
// everything matches this computer and the key asked for, and the addon loads in another process with the version of
// the package. Otherwise it removes the copy and any addon already in place, says why, and answers `valid=false` in
// $GITHUB_OUTPUT: the workflow compiles, as without a cache. It only fails if a rejected addon stays in the package.
//
// The digest finds damage, not an attack: whoever can write the cache can write both files. What keeps the copy
// trustworthy is that only a push to main saves it (.github/workflows/ci.yml).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_PLATFORMS } from './native-pack.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

/** @typedef {{ copy: string, core: string, platform?: string, version?: string }} Places */

/** @param {string} dir */
const addons = (dir) => readdirSync(dir).filter((name) => name.endsWith('.node'));
/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const HOST = `${process.platform}-${process.arch}`;
/** Names that the loader of the package looks for. @param {string} platform */
const names = (platform) =>
  Object.values(BUILD_PLATFORMS)
    .filter((p) => p === platform || p.startsWith(`${platform}-`))
    .map((p) => `foker-core.${p}.node`);

/** @param {string} key @param {Places} places */
export function seal(key, { copy, core, platform = HOST }) {
  const [file, ...others] = addons(core);
  if (!file || others.length) throw new Error(`expected one addon in ${core}, found ${others.length + (file ? 1 : 0)}`);
  const bytes = readFileSync(join(core, file));
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, file), bytes);
  writeFileSync(
    join(copy, 'seal.json'),
    `${JSON.stringify({ key, platform, file, size: bytes.length, sha256: sha256(bytes) })}\n`,
  );
}

/** Version reported by an addon, loaded in another process: a damaged library can end the one that loads it.
 * @param {string} path */
function versionOf(path) {
  const run = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(require(process.argv[1]).versionInfo().coreVersion)', path],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return run.status === 0 ? run.stdout : '';
}

/**
 * Puts the restored addon in place, or explains why it cannot be used.
 * @param {string} key
 * @param {Places} places
 * @returns {string} empty when the addon is in place
 */
export function open(key, { copy, core, platform = HOST, version }) {
  const reason = (() => {
    try {
      const saved = JSON.parse(readFileSync(join(copy, 'seal.json'), 'utf8'));
      if (saved.key !== key) return 'saved for another key';
      if (saved.platform !== platform) return `saved for ${JSON.stringify(saved.platform)}`;
      const [file, ...others] = addons(copy);
      // The name comes from the directory, never from the seal: it cannot point outside the copy.
      if (!file || others.length || file !== saved.file || !names(platform).includes(file)) return 'unexpected files';
      const bytes = readFileSync(join(copy, file));
      if (bytes.length !== saved.size || sha256(bytes) !== saved.sha256) return 'damaged addon';
      const expected = version ?? JSON.parse(readFileSync(join(core, 'package.json'), 'utf8')).version;
      if (versionOf(join(copy, file)) !== expected) return 'the addon does not load or has another version';
      for (const old of addons(core)) rmSync(join(core, old));
      copyFileSync(join(copy, file), join(core, file));
      return '';
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? 'incomplete copy' : 'unreadable copy';
    }
  })();
  if (reason) {
    // Windows can hold for a moment a library that was just loaded.
    const retry = { force: true, maxRetries: 5, retryDelay: 200 };
    for (const old of addons(core)) rmSync(join(core, old), retry);
    try {
      rmSync(copy, { recursive: true, ...retry });
    } catch {
      // Nothing reads the copy again, and `seal` starts from an empty one.
    }
  }
  return reason;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, key] = process.argv.slice(2);
  const places = { copy: join(root, 'target', 'ci-addon'), core: join(root, 'packages', 'core') };
  if (!key || (command !== 'seal' && command !== 'open')) {
    console.error('usage: node scripts/ci-addon.mjs seal|open <key>');
    process.exit(2);
  }
  if (command === 'seal') seal(key, places);
  else {
    const reason = open(key, places);
    console.log(reason ? `addon not reused, it will be compiled: ${reason}` : 'addon reused');
    if (process.env['GITHUB_OUTPUT']) appendFileSync(process.env['GITHUB_OUTPUT'], `valid=${!reason}\n`);
  }
}
