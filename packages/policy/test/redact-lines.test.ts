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

test('no prefix, color, width or mixed line leaves a part of the key', () => {
  const short = ['MIIEpAIBAAKCAQEAxF', 'AKEfakeFAKEfakeFAK', 'EfakeFAKEfakeFAKE1', 'VEFJTFNFQ1JFVA=='];
  const long = [body(1), body(2), 'VEFJTFNFQ1JFVA=='];
  const shapes: ((l: string, i: number) => string)[] = [
    (l) => `\u001b[32m${l}\u001b[0m`,
    (l) => `k.pem:${l}`,
    (l, i) => `${i + 1}:${l}`,
    (l) => `2026-01-01 INFO ${l}`,
    (l) => `${l}\r`,
    (l) => `"${l}\\n" +`.replace(' +', ','),
    (l, i) => (i === 0 ? `job: ${l}` : l),
  ];
  for (const lines of [short, long])
    for (const [n, shape] of shapes.entries()) {
      const text = [mark('BEGIN', 'RSA '), ...lines, mark('END', 'RSA ')].map(shape);
      text.splice(3, 0, 'progress 40%');
      const out = run(text).join('\n');
      for (const l of lines) assert.ok(!out.includes(l.replace(/=+$/, '')), `${n}: ${l}`);
      assert.match(out, /progress 40%/);
    }
});

test('PGP and SSH2 blocks are hidden, and a key without an end does not hide the log', () => {
  for (const [begin, end] of [
    [`-----BEGIN PGP ${'PRIVATE'} KEY BLOCK-----`, `-----END PGP ${'PRIVATE'} KEY BLOCK-----`],
    [`---- BEGIN SSH2 ENCRYPTED ${'PRIVATE'} KEY ----`, `---- END SSH2 ENCRYPTED ${'PRIVATE'} KEY ----`],
  ] as const)
    assert.doesNotMatch(run([begin, '', body(1), body(2), '=aB3d', end]).join('\n'), /MIIE|aB3d/);
  const out = run([mark('BEGIN'), body(1), ...Array.from({ length: 30 }, (_, i) => `Error: step ${i} failed`)]);
  assert.equal(out.filter((l) => l.startsWith('Error: step')).length, 30);
});

test('the end of a key is hidden with text after it, and a commit is not a key', () => {
  const tail = 'Secr3tTail9xQ==';
  for (const line of [
    `${tail} 3ms`,
    `${tail}<br>`,
    `{"msg":"${tail}"}`,
    `  "${tail}\\n" +`,
    'Secr3tTail9xQabc done',
    'Secr3tTail/9xQ<br>',
  ])
    assert.doesNotMatch(run([mark('BEGIN'), body(1), body(2), line, mark('END')]).join('\n'), /Secr3tTail/, line);
  const commit = `commit ${'9fceb02d0ae598e95dc970b74767f19372d61af8'}`;
  assert.equal(run([`Error: expected "${mark('BEGIN')}" in key.pem`, commit])[1], commit);
});
