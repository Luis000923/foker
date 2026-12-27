import { describe, expect, it } from 'vitest';
import { realValues, scanAddedLines, scanText } from '../src/index.js';

/** Every credential here is invented. */
const SECRETS = [
  'password: hunter2',
  'the old password was Tr0ub4dor',
  'PIN 4821',
  'PIN: 4821',
  'db pass = S3cret-9x',
  'clave: girasol',
  'contraseña del servidor, clave = Verano2024',
  'api key: 9f8e7d6c5b4a',
  'admin password is "sunshine"',
  "token -> 'ab12cd34ef'",
  'password => Winter!Storm',
  'see postgres://app:s3cr3t@db.internal/app',
  'OTP 993311',
  'root pw S3cr3t!9',
];
const PROSE = [
  'password: required',
  'password: <your password>',
  'password: ${DB_PASSWORD}',
  'password: changeme',
  'password: postgres',
  'the password of the database, 12 characters or more',
  'password: at least 12 characters',
  'token: string',
  'token expires in 3600 seconds',
  'token: 3600',
  'the secret is read from /run/secrets/db.txt',
  'secret: /run/secrets/db',
  'password hash: sha256',
  'api key: see https://example.com/keys2',
  'secret: DB_PASSWORD_2',
  'token_endpoint_auth: client_secret_basic',
  'PIN 4 digits',
  'postgres://user:password@localhost/app',
  'postgres://<user>:<password>@localhost/app',
  'use utf8 and base64, see crypt(3)',
  "don't put the password here",
  'pin v4.2.2',
  'pin: v4.2.2',
  'pin 2024 release of the image',
  'Max pass 1000',
  'jwt secret: HS256/RS256',
  'api key: log4j2',
];
const FORMATS: [string, (comment: string) => string][] = [
  ['config/app.example.yml', (c) => `db:\n  # ${c}\n  host: localhost`],
  ['docker-compose.yaml', (c) => `db:\n  host: localhost # ${c}\n  port: 1`],
  ['app.toml', (c) => `[db]\n# ${c}\nport = 1`],
  ['settings.ini', (c) => `[db]\n; ${c}\nport = 1`],
  ['my.cnf.sample', (c) => `[client]\n# ${c}\nport = 1`],
  ['app.properties', (c) => `a=1\n# ${c}\nb=2`],
  ['nginx.conf.dist', (c) => `a 1;\n# ${c}\nb 2;`],
  ['tsconfig.jsonc', (c) => `{\n  // ${c}\n  "a": 1 }`],
  ['a.json5', (c) => `{\n   * ${c}\n */ a: 1 }`],
  ['config.sample.json', (c) => `{\n  "_comment": ${JSON.stringify(c)},\n  "a": 1 }`],
];

describe('secrets in the comments of configuration files', () => {
  it.each(FORMATS)('%s: finds what looks real and never repeats it', (file, wrap) => {
    for (const comment of SECRETS) {
      const found = scanText(wrap(comment), { file });
      expect(
        found.map((f) => [f.rule, f.line]),
        comment,
      ).toEqual([['secret/config-comment', 2]]);
      const value = comment.split(/[\s"']+/).findLast((word) => word) as string;
      expect(JSON.stringify(found)).not.toContain(value);
    }
  });
  it.each(FORMATS)('%s: leaves documentation, examples and placeholders alone', (file, wrap) => {
    for (const comment of PROSE) expect(scanText(wrap(comment), { file }), comment).toEqual([]);
  });

  it('reads comments only, only of configuration files, and never of a lockfile', () => {
    for (const [file, text] of [
      ['app.yml', 'url: "x # password: hunter2"'],
      ['app.yml', "title: 'it''s # password: hunter2'"],
      ['README.md', '# password: hunter2'],
      ['src/a.ts', '// password: hunter2'],
      ['pnpm-lock.yaml', '# password: hunter2'],
      ['a/package-lock.json', '"_comment": "password: hunter2"'],
    ])
      expect(scanText(text as string, { file: file as string }), text).toEqual([]);
    expect(scanText('# password: hunter2')).toEqual([]);
  });

  it('says the line of the file and one finding for a line', () => {
    const lines = [{ line: 41, text: '# password: hunter2' }];
    expect(scanAddedLines([{ file: 'a.yml', lines }]).map((f) => f.line)).toEqual([41]);
    const known = `# password: ${['AKIA', 'Q3EGRT5YHB2WLM7N'].join('')}`;
    expect(scanText(known, { file: 'a.yml' }).map((f) => f.rule)).toEqual(['secret/aws-access-key']);
  });

  it('a template of the environment also refuses a value beside its name or with a bracket', () => {
    for (const line of ['# PIN 4821', '# Summer(2024)', '# old: Summer{2024}', '# password sun4flower'])
      expect(realValues(line), line).toEqual(['line 1']);
    for (const line of ['# PIN of 4 digits', '# see crypt(3)', '# the password, required'])
      expect(realValues(line), line).toEqual([]);
  });

  it('reads hostile text in linear time', () => {
    for (const text of [
      `# ${'pass: '.repeat(100_000)}`,
      `# ${'pass '.repeat(300)}\n`.repeat(500),
      `#${' #'.repeat(200_000)}`,
      `a: ${'"'.repeat(3999)}`,
      `# ${'://a:'.repeat(380)}`,
      `# ${'='.repeat(1900)}`,
      `"_comment":${' '.repeat(3900)}x`,
    ])
      for (const file of ['a.yml', 'a.json']) {
        const begun = performance.now();
        scanText(text, { file });
        expect(performance.now() - begun, text.slice(0, 12)).toBeLessThan(1500);
      }
  });
});
