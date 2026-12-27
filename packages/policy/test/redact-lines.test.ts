import assert from 'node:assert/strict';
import { lineRedactor } from '@foker/policy';
import { test } from 'vitest';

const body = (i: number) => `${i}MIIEpAIBAAKCAQEAxFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKE`.slice(0, 64);
// In two parts, so that no scanner takes the tests for a leak.
const mark = (edge: 'BEGIN' | 'END', kind = '') => `-----${edge} ${kind}${'PRIVATE'} KEY-----`;
const key = (kind = 'RSA ') => [
  mark('BEGIN', kind),
  body(1),
  body(2),
  body(3),
  'Zm9vYmFyYmF6cXV4==',
  mark('END', kind),
];
const run = (lines: string[]) => {
  const clean = lineRedactor();
  return lines.map(clean);
};

test('a private key split in lines leaves nothing of its body', () => {
  for (const kind of ['RSA ', 'EC ', 'OPENSSH ', ''])
    for (const prefix of ['', '+', '  ', 'job\tstep\t2026-12-27T10:00:00.0Z ', '12 | ']) {
      const out = run(['before', ...key(kind).map((l) => prefix + l), 'after it']);
      assert.equal(out[0], 'before');
      assert.equal(out.at(-1), 'after it');
      assert.doesNotMatch(out.join('\n'), /MIIE|Zm9v/, `${kind}|${prefix}`);
    }
});

test('an encrypted key keeps no header, and two keys in a row are both hidden', () => {
  const [begin, ...rest] = key();
  const encrypted = [begin as string, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0011223344556677', '', ...rest];
  const out = run([...encrypted, ...key('EC '), 'done']).join('\n');
  assert.doesNotMatch(out, /MIIE|0011223344556677/);
  assert.match(out, /done$/);
});

test('a message that names the mark does not hide the errors after it', () => {
  const out = run([
    `expected "${mark('BEGIN')}" in key.pem`,
    "src/a.ts(1,2): error TS2304: Cannot find name 'x'.",
    'Error: bad key',
  ]);
  assert.match(out[1] as string, /TS2304/);
  assert.equal(out[2], 'Error: bad key');
});

test('the key of a service account is hidden without its other fields', () => {
  const out = run(['{', `  "private_key": "${mark('BEGIN')}\\nMIIEfakefakefake\\n${mark('END')}\\n",`, '}']);
  assert.doesNotMatch(out.join('\n'), /MIIE/);
});
