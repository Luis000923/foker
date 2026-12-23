/** The redaction rules run in linear time and detect what the expressions they replaced detected. */
import { redactSecrets } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import { redact } from '../src/index.js';

const k = (...parts: string[]) => parts.join('');
const KEYS = 'password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret';

/** The previous rules of protect.ts, kept only as the reference of the comparison (inputs here are short). */
function reference(text: string): string {
  return redactSecrets(text)
    .replace(/\bsk-(?:[a-z]+-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED:api-key]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, '$1:[REDACTED]@')
    .replace(
      new RegExp(`\\b((?:[\\w-]*?)(?:${KEYS})[\\w-]*["']?\\s*[:=]\\s*["']?)([^\\s"',;]{4,})`, 'gi'),
      '$1[REDACTED]',
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]');
}

/** The previous catalog expressions for the two rules that became scanners. */
const JWT = /\beyJ[A-Za-z0-9_-]{13,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g;
const PEM = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----)?/g;

/** Both expressions with the catalog's rule for overlaps: the earliest match absorbs those it touches. */
function referenceCatalog(text: string): string {
  const found = (
    [
      [JWT, 'jwt'],
      [PEM, 'private-key-pem'],
    ] as const
  )
    .flatMap(([pattern, rule]) =>
      [...text.matchAll(pattern)]
        // The catalog's placeholder exemption.
        .filter((m) => !/EXAMPLE|xxxx/i.test(m[0]))
        .map((m) => ({ start: m.index, end: m.index + m[0].length, rule })),
    )
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: typeof found = [];
  for (const match of found) {
    const prior = merged.at(-1);
    if (!prior || prior.end <= match.start) merged.push(match);
    else prior.end = Math.max(prior.end, match.end);
  }
  return merged.reduceRight((out, m) => `${out.slice(0, m.start)}[REDACTED:${m.rule}]${out.slice(m.end)}`, text);
}

const BEGIN = k('-----BEGIN ', 'RSA PRIVATE KEY-----');
const END = k('-----END ', 'RSA PRIVATE KEY-----');
const PIECES = [
  ...['password', 'Token', 'api_key', 'apiKey', 'client-secret', 'my', 'pwd', 'name', 'a', 'b1', 'ssh'],
  ...['=', ':', ' ', '  ', '\n', '"', "'", '-', '_', '.', ',', ';', '/', '://', '@', '+'],
  ...['https', 'postgres', 'user', 'hunter2x', 'abc', 'abcd', 'longvalue-123456', 'eyJ', 'eyJhbGciOiJIUzI1NiJ9'],
  ...['abcdefgh', 'abcdefghijklmnop', 'Bearer ', 'sk-', 'proj-', 'Zq7Xw2Lm9Pk4Rt8Vb3Nc6Hd1', BEGIN, END],
  k('hunter', '2-Synthetic-Pw'),
  k('s3cr', 'etUrlPw'),
  k('AKIA', 'Q7TZ4K9M2WXP5R3N'),
  k('ghp_', 'Xy7Kd9Qm2Lp4Rt8Vb3Nc6Hd1Jf5Gs0YaWe12'),
];

function* corpus(cases: number): Generator<string> {
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  for (let i = 0; i < cases; i++) {
    let text = '';
    for (let j = 1 + next(14); j > 0; j--) text += PIECES[next(PIECES.length)];
    yield text;
  }
}

const FIXED = [
  `password=${k('hunter', '2-Synthetic-Pw')}`,
  `postgres://app:${k('s3cr', 'etUrlPw')}@db/x`,
  `-password: "abcd" a=token=abcd1234 x--api-key='abcdef'`,
  '1a://u:pass@h a.b://u:pass@h _x://u:pass@h',
  k('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTYifQ', '.', 'SflKxwRJSMeKKF2QT4fwpM', '-- tail'),
  k('x-eyJ', 'aaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccc---.d'),
  k('eyJ', 'aaaaaaaa.eyJbbbbbbbbbbbbbbbb.cccccccccccccccc.dddddddddddddddddd'),
  `${BEGIN}\nAAAA\n${END} ${BEGIN} no end ${BEGIN} x ${END}`,
];

describe('redaction rules', () => {
  it('detect exactly what the replaced expressions detected', () => {
    for (const text of [...FIXED, ...corpus(20_000)]) expect(redact(text), JSON.stringify(text)).toBe(reference(text));
  });

  it('the catalog scanners match the replaced JWT and PEM expressions', () => {
    const segments = ['eyJ', 'eyJaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccc', '-', '.', '.', ' ', 'x', BEGIN, END];
    let seed = 11;
    for (let i = 0; i < 20_000; i++) {
      let text = '';
      for (let j = 0; j < 12; j++) {
        seed = (seed * 48271) % 2147483647;
        text += segments[seed % segments.length];
      }
      const expected = referenceCatalog(text);
      expect(redactSecrets(text), JSON.stringify(text)).toBe(expected);
    }
  });

  const HOSTILE = [
    ...['a', 'a-', 'a.', 'a=', 'token-', '-token', 'password-', 'password ', 'password=', 'secret', 'key-', 'SG.'],
    ...['eyJ', 'eyJ-', '-eyJaaaaaaaaaaa', 'eyJaaaaaaaaaaaaa.', '://', 'a://', 'a://b:', 'a://b:c', 'sk-', 'sk-a '],
    ...['Bearer ', 'xoxb-', 'heroku ', '12345678-', '"private_key_id":"x" ', '"private_key":"x" ', `${BEGIN} `],
    ...[`${k('AKIA', 'Q7TZ4K9M2WXP5R3N')} `, 'aws_secret_access_key', ' ', '"', '_', '-', 'a b '],
  ];

  it.each(HOSTILE)('stays fast on 200 KB of %j', (unit) => {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    redact(text);
    redactSecrets(text);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('stays fast on long blank runs after a keyword', () => {
    const blank = ' '.repeat(200_000);
    const started = performance.now();
    for (const word of ['password', 'heroku', 'Bearer', 'token:']) redact(`${word}${blank}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
