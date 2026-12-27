import assert from 'node:assert/strict';
import { lineRedactor, redactSecrets } from '@foker/policy';
import { test } from 'vitest';

const body = (i: number) => `${i}MIIEpAIBAAKCAQEAxFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfake`.slice(0, 64);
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

const lines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => body(from + i));
const progress = (n: number) => Array.from({ length: n }, (_, i) => `progress ${i} of the job`);

test('a key has no limit of lines, and what interrupts it does not show it', () => {
  for (const text of [
    [mark('BEGIN'), ...lines(900), mark('END')],
    [mark('BEGIN'), ...lines(2), ...progress(20), ...lines(3, 3), 'VEFJTFNFQ1JFVA==', mark('END')],
    [mark('BEGIN'), ...lines(2), ...progress(500), ...lines(3, 3), mark('END')],
    [mark('BEGIN'), ...lines(5)],
  ]) {
    const out = run(text);
    assert.doesNotMatch(out.join('\n'), /MIIE|VEFJ/);
    assert.equal(
      out.filter((l) => l.startsWith('progress')).length,
      text.filter((l) => l.startsWith('progress')).length,
    );
  }
});

test('the body of a key is known without its BEGIN, and what is public stays', () => {
  for (const start of ['MIIEpAIBAAKCAQEA', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'MHcCAQEE', 'b3BlbnNzaC1rZXktdjE'])
    assert.equal(run([`${start}fakeFAKE`])[0], '[REDACTED:private-key-pem]', start);
  assert.doesNotMatch(run([...lines(5), 'VEFJTFNFQ1JFVA==', mark('END')]).join('\n'), /MIIE|VEFJ/);
  const cert = ['-----BEGIN CERTIFICATE-----', ...lines(3), '-----END CERTIFICATE-----'];
  assert.deepEqual(run(cert), cert);
  const plain = ['a'.repeat(64), '9f'.repeat(32), 'Error: x', `sha512-${'aB3d'.repeat(21)}==`, 'src/a.ts:3:4 fooBar1'];
  assert.deepEqual(run(plain), plain);
});

test('a token cut by the end of a line is hidden on both sides', () => {
  const token = `ghp_${'abcdefghijklmnopqrstuvwxyz'}0123456789`;
  for (const at of [4, 6, 10, 20, 30])
    for (const glue of ['', '\\']) {
      const out = run([
        `curl -H "Authorization: ${token.slice(0, at)}${glue}`,
        `${token.slice(at)}" https://example.test`,
      ]);
      assert.doesNotMatch(out.join('\n'), /ghp_a|0123456789/);
      assert.match(out[1] as string, /https:\/\/example\.test$/);
    }
  const plain = ['the prefix is ghp_', 'error 12 in line', 'uses sk-learn', 'version10 is old'];
  assert.deepEqual(run(plain), plain);
});

test('a text that was cut in the middle of a key does not show it', () => {
  const text = [mark('BEGIN'), ...lines(3)].join('\n');
  assert.equal(redactSecrets(text), '[REDACTED:private-key-pem]');
  assert.equal(redactSecrets(`${text}\nError: read failed`), '[REDACTED:private-key-pem]\nError: read failed');
});

test('a public mark in a message does not turn off the search, and the text around a key stays', () => {
  for (const m of ['error: missing -----BEGIN CERTIFICATE----- header', '-----BEGIN PUBLIC KEY-----'])
    assert.doesNotMatch(run([m, ...progress(50), ...lines(25)]).join('\n'), /MIIE/);
  assert.equal(run([`Error: expected digest ${body(1)}`])[0], 'Error: expected digest [REDACTED:private-key-pem]');
});

test('a cut key with headers, or of PGP, does not show its body', () => {
  const headers = ['Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,00FF', ''];
  assert.doesNotMatch(redactSecrets([mark('BEGIN', 'RSA '), ...headers, ...lines(5)].join('\n')), /MIIE/);
  const pgp = `-----BEGIN PGP ${'PRIVATE'} KEY BLOCK-----`;
  assert.doesNotMatch(redactSecrets([pgp, '', ...lines(5), '=aB3d'].join('\n')), /MIIE|aB3d/);
});

test('named secrets of the environment and of headers are hidden in output', () => {
  for (const [name, value] of [
    ['AWS_SECRET_ACCESS_KEY=', `/K7MDENGbPxRfi${'CYzq8Lw0vTn3sAqUe5dHj2Xo1'}`],
    ['Bearer ', `/9aB3dE5f/G7hJ9${'kL2mN4pQ6r'}`],
    ['DB_PASSWORD=', `Summer${'time2024'}`],
    ['POSTGRES_PASSWORD=', `correct-horse-${'battery-42'}`],
  ] as const)
    assert.ok(!(run([name + value])[0] as string).includes(value), name);
  const v = `aB3dE5fG7hJ9${'kL2mN4pQ'}`;
  for (const l of [`DB_PASSWORD=${v}`, `export NPM_TOKEN="${v}"`, `Authorization: Bearer ${v}`])
    assert.ok(!(run([l])[0] as string).includes(v), l);
  const plain = [
    'Basic configuration2 done',
    'Bearer authentication-v2 failed',
    'MY_TOKEN=/usr/lib/node18/token',
    'JWT_SECRET= process.env.JWT_SECRET_V2',
    'INPUT_TOKENS=1234567890123',
    'Basic authentication is needed',
    'TOKEN=***',
  ];
  assert.deepEqual(run(plain), plain);
});

const V = `hunter${'hunterxy'}`;
const D = `aB3dE5fG${'7hJ9kL2m'}`;
test('a value is known by its name or its place, also without digits', () => {
  const secrets = [
    `client_secret: ${V}`,
    `  client_secret: "${V}"`,
    `"clientSecret":"${V}"`,
    `{\\"client_secret\\":\\"${V}\\"}`,
    `mysql --password ${V}`,
    `cli --password=${V}`,
    `cli --token "${V}"`,
    `DB_PASSWORD=${V}`,
    `export SECRET_KEY_BASE='${V}'`,
    `spring.datasource.password=${V}`,
    `password: ${V}`,
    `  db_password: '${V}' # prod`,
    `postgres://app:${V}@db:5432/x`,
    `https://${D}ZZ@github.com/a`,
    `https://x.test/?sig=${D}&a=1`,
    `https://x.test/?access_token=${V}`,
    `Authorization: Basic ${V}==`,
    `> X-Api-Key: ${V}`,
    `Set-Cookie: sid=${V}; Path=/`,
    `curl -u admin:${V} https://x`,
    `machine a login b password ${V}`,
    `CREATE USER a IDENTIFIED BY '${V}'`,
    `//registry.npmjs.org/:_authToken=${V}`,
    `INFO token: ${D}`,
    `"password": "${V} 9 words"`,
    `AccountKey=${D}`,
    `passphrase => "${V}"`,
  ];
  for (const line of secrets) {
    const out = run([line])[0] as string;
    assert.ok(!out.includes(V) && !out.includes(D), line);
  }
  const next: string[][] = [
    ['client_secret: |', `  ${V}`, `  ${D}`],
    ['password:', `  ${V}`],
    ['cli --password \\', `  ${V} \\`],
    ['"secret":', `  "${V}",`],
  ];
  for (const lines of next)
    assert.ok(
      !run([...lines, 'name: x'])
        .join('\n')
        .includes(V),
      lines[0],
    );
});

test('text that only speaks of secrets stays', () => {
  const plain = [
    "error TS2322: Property 'token' is missing in type",
    'Unexpected token: identifier',
    'SyntaxError: Unexpected token < in JSON at position 0',
    'password: required',
    '"password": "The password field is required."',
    'PWD=/root',
    'max_tokens: 4096',
    'INPUT_TOKENS=1234567890123',
    'token: string;',
    'const token = getToken();',
    'secret = process.env.SECRET',
    '--password <value>',
    '--token is required for this command',
    '--password-stdin',
    '  --token string   Access token',
    'git@github.com:a/b.git',
    'https://example.test:8080/a@b',
    'http://localhost:3000/',
    'Authorization: required',
    'credentials: include',
    'password: ${{ secrets.X }}',
    'DB_PASSWORD=***',
    'secret: false',
    'src/token.ts:12:3 error',
    'authentication token expired',
    'token === undefined',
    'npm warn deprecated token-types@1.0',
    'API_KEY=<your key>',
    'key: value',
    'Basic authentication is needed',
    'docker run -u 1000:1000 x',
    'cookie: session=null',
  ];
  for (const line of plain) assert.equal(run([line])[0], line);
  assert.deepEqual(run(['token:', '  enabled: true']), ['token:', '  enabled: true']);
});

test('names cut by a line, short names and a second pass', () => {
  for (const lines of [[`DB_PASS=${V}`], ['password: \\', V], ['Authorization: Bearer', V], [`password: ${V}1,`]])
    assert.ok(
      !run([...lines, 'x'])
        .join('\n')
        .includes(V),
      lines[0],
    );
  const once = run([`https://${D}ZZ@github.com/a`]);
  assert.deepEqual(run(once), once);
});

test('a line of only spaces after a name takes no quadratic time', () => {
  for (const end of ['x y', '| z z']) {
    const started = performance.now();
    run([`password:${' '.repeat(300_000)}${end}`]);
    assert.ok(performance.now() - started < 3000);
  }
});

test('a secret that spans lines is hidden, with the prefix of CI or of a diff too', () => {
  const cases: Record<string, string[]> = {
    'env next line': ['DB_PASS=', V],
    'env next line digits': ['DB_PASSWORD=', D],
    'env quote open': ['DB_PASSWORD="', V, '"'],
    'env backslash': ['DB_PASSWORD=\\', V],
    'env multiline quoted': [`DB_PASSWORD="${V}`, `${D}`, 'tail"'],
    'export next': ['export API_KEY=', D],
    'spaces =': ['client_secret =', V],
    'json next line': ['"password":', `"${V}"`],
    'json array': ['"tokens": [', `"${V}",`, `"${D}"`, ']'],
    'json escaped nl': [`{"password":"${V}\\n${D}"}`],
    'yaml |': ['password: |', `  ${V}`],
    'yaml > two': ['password: >-', `  ${V}`, `  ${D}`],
    'yaml quoted multi': [`password: "${V}`, `  ${D}"`],
    'yaml list': ['passwords:', `  - ${V}`, `  - ${D}`],
    'flag newline': ['cli --password \\', V],
    prompt: ['Password:', V],
    'header wrapped': ['Authorization: Bearer', D],
    xml: ['<password>', V, '</password>'],
    'xml one': [`<password>${V}</password>`],
    heredoc: ['cat > .env <<EOF', `DB_PASS=${V}`, 'EOF'],
    'toml triple': ['secret = """', V, '"""'],
    'env dump diff': ['+DB_PASS=', `+${V}`],
    'ci prefix': ['job\tstep\t2026-12-27T10:00:00.1Z DB_PASS=', `job\tstep\t2026-12-27T10:00:00.1Z ${V}`],
    'ci yaml': ['job\tstep\t2026-12-27T10:00:00.1Z password: |', `job\tstep\t2026-12-27T10:00:00.1Z   ${V}`],
  };
  for (const [name, lines] of Object.entries(cases)) {
    const out = run([...lines, 'done']).join('\n');
    assert.ok(!out.includes(V) && !out.includes(D), name);
    assert.ok(out.endsWith('done'), name);
  }
});

test('the lines after an empty name or a stray quote stay when they are no value', () => {
  const cases = [
    ['DB_PASS=', 'API_HOST=example.test', 'error: a1'],
    ['DB_PASS=', 'NODE_ENV=production1'],
    ['Password:', 'Listening on 3000'],
    ['password:', '  required: true', '  type: string'],
    ['secrets:', '  - db_password', '  - api_key'],
    ['tokens:', '- name: x1', '  id: 12345678'],
    ['- password: |', '  user: admin1'],
    ['secret:', 'src/a.ts(3,4): error TS1005'],
    ['token:', 'at foo.test.ts:12:3'],
    ['Missing token', 'step12345678'],
    ['API_KEY=', 'API_SECRET=', 'done'],
    ['key: "x', 'FAIL src/a1.test.ts'],
    ['error: token:', 'src/index1.ts:3:4'],
    ["password: '", '✖ 3 errors'],
    ['secret:', '2 failed'],
    ['password:', 'ERR_PNPM_1234'],
    ['token:', 'test-login-form-3'],
  ];
  for (const lines of cases) assert.deepEqual(run(lines), lines);
  assert.deepEqual(run(['token="abc', 'error: build failed 3 times']).slice(1), ['error: build failed 3 times']);
});

test('long lines after or around a name take no quadratic time', () => {
  const long = 400_000;
  const cases = [
    [`password="${'a '.repeat(long / 2)}`],
    ['<password>'.repeat(long / 10)],
    [`${'a'.repeat(long)} | `],
    ['\t'.repeat(long)],
    ['password:', `${' '.repeat(long)}x`],
    ['password:', `abcdef${' '.repeat(long)}x`],
    [`--token${' '.repeat(long)}x`],
  ];
  for (const lines of cases) {
    const started = performance.now();
    run(lines);
    assert.ok(performance.now() - started < 3000);
  }
});

test('indentation with tabs is no column of CI', () => {
  for (const lines of [
    ['\tpassword: |', `\t\t${V}`],
    ['\t"password":', '\t\t"abcd-efgh-ijkl"'],
  ])
    assert.match(run(lines)[1] as string, /REDACTED/);
});

test('an error after an open quote, a list or an empty name is shown', () => {
  const errors = ['ECONNREFUSED', 'TS2322', 'error', 'Killed', 'exit=137', 'src/a.ts:4:2', 'v22.23.2', 'HTTP500Error'];
  for (const open of ['password: "', 'token: "unexpected', 'password:'])
    for (const error of errors) assert.equal(run([open, error])[1], error, `${open} ${error}`);
  assert.equal(run(['tokens:', '- NullPointerException'])[1], '- NullPointerException');
  const many = run(['password: "', ...Array.from({ length: 200 }, () => V)]);
  assert.ok(many.filter((line) => line !== V).length <= 21);
});

test('spaces at the end of a line do not matter', () => {
  for (const lines of [
    [`DB_PASS=${' '.repeat(60)}`, D],
    ['password:  ', `  ${V}   `],
    ['tokens:', `  - ${D}  `],
  ])
    assert.match(run(lines)[1] as string, /REDACTED/);
});
