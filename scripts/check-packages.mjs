#!/usr/bin/env node
// Package gate: what `npm publish` would send holds no path of a person's computer, no private tool or session
// link, no credential file and no file that does not belong in a package, and every package carries its licence.
//
//   node scripts/check-packages.mjs <tarball.tgz | directory with tarballs>...
//
// A finding names the package, the file and the kind of match, never the matched text. Exit 1 on any finding.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { personalPath } from './check-docs.mjs';
import { scanText } from './check-privacy.mjs';
import { LEGAL_FILES } from './native-pack.mjs';

/** Built from parts so that this file does not match itself. */
const PRIVATE = new RegExp(['auto' + 'devfoker', 'foker-' + 'dev-'].join('|'), 'i');
/** Files that never belong in a package. `.env.example` and the like are templates. */
const UNWANTED =
  /(?:^|\/)(?:\.env(?:\.(?!example|sample|template)[^/]*)?|\.npmrc|\.netrc|\.pypirc|\.git|\.foker|\.claude\.json|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|[^/]+\.(?:pem|p12|key|tgz|log))(?:$|\/)/i;

/**
 * Regular files of an npm tarball (ustar with pax headers, as npm writes it).
 * @param {Buffer} archive @returns {{ path: string, data: Buffer }[]}
 */
export function readTarball(archive) {
  const tar = gunzipSync(archive);
  /** @type {{ path: string, data: Buffer }[]} */
  const files = [];
  let long = '';
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (/** @type {number} */ start, /** @type {number} */ length) =>
      header.toString('utf8', start, start + length).replace(/\0.*$/s, '');
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size)) throw new Error('unreadable tar header');
    const data = tar.subarray(at + 512, at + 512 + size);
    const type = field(156, 1);
    if (type === 'x') long = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1] ?? '';
    else if (type !== 'g') {
      const prefix = field(345, 155);
      const path = long || (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      long = '';
      if (type === '0' || type === '') files.push({ path: path.replace(/^package\//, ''), data });
      else if (type !== '5') files.push({ path: `${path} (link or special file)`, data: Buffer.from('') });
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** @param {{ path: string, data: Buffer }[]} files @returns {{ path: string, kind: string }[]} */
export function inspect(files) {
  /** @type {{ path: string, kind: string }[]} */
  const out = [];
  for (const { path, data } of files) {
    if (UNWANTED.test(path) || path.endsWith('(link or special file)')) out.push({ path, kind: 'unexpected file' });
    // latin1 keeps every byte, so text inside a native addon is seen as well.
    const text = data.toString('latin1');
    if (text.split('\n').some(personalPath)) out.push({ path, kind: 'personal path' });
    if (PRIVATE.test(text) || PRIVATE.test(path)) out.push({ path, kind: 'private tool' });
    for (const kind of new Set(scanText(text).map((f) => f.kind))) out.push({ path, kind });
  }
  for (const legal of LEGAL_FILES)
    if (!files.some((f) => f.path === legal)) out.push({ path: legal, kind: 'missing file' });
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tarballs = process.argv.slice(2).flatMap((path) =>
    statSync(path).isDirectory()
      ? readdirSync(path)
          .filter((f) => f.endsWith('.tgz'))
          .map((f) => join(path, f))
      : [path],
  );
  let bad = 0;
  for (const tarball of tarballs)
    for (const { path, kind } of inspect(readTarball(readFileSync(tarball)))) {
      bad++;
      console.error(`${basename(tarball)}: ${path}: ${kind}`);
    }
  if (!tarballs.length) console.error('no tarball found');
  else console.log(bad ? `packages: ${bad} problem(s)` : `packages: OK (${tarballs.length})`);
  process.exitCode = bad || !tarballs.length ? 1 : 0;
}
