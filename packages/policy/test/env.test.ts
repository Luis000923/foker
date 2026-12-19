import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describeEnv, parseEnv, placeholder, redactSecrets, renderSafeEnv, scanText } from '@foker/policy';
import { test } from 'vitest';

const rand = (n: number) => randomBytes(n).toString('base64url');
const JWT = `synthetic_${rand(24)}`;
const APIKEY = `sk_test_SYNTHETIC_${rand(20)}`;
const DB = 'postgres://synthetic_user:synthetic_pw_9f3k@db.internal:5432/app';
const find = (list: ReturnType<typeof describeEnv>, n: string) => {
  const e = list.find((x) => x.name === n);
  assert.ok(e, n);
  return e;
};

const example = `# Conexión a la base de datos
DATABASE_URL=postgres://user:pass@localhost:5432/app
JWT_SECRET=
API_KEY=changeme
# Puerto HTTP
PORT=3000
NODE_ENV=development
`;
const env = `DATABASE_URL=${DB}\nJWT_SECRET=${JWT}\nAPI_KEY=${APIKEY}\nPORT=3000\nNODE_ENV=development\nONLY_ENV=1\n`;

test('ejemplo del issue: secretos a placeholder, públicos literales', () => {
  const list = describeEnv({ env, example });
  for (const n of ['DATABASE_URL', 'JWT_SECRET', 'API_KEY']) {
    const e = find(list, n);
    assert.equal(e.kind, 'secret');
    assert.equal(e.value, placeholder(n));
  }
  assert.equal(find(list, 'PORT').value, '3000');
  assert.equal(find(list, 'PORT').kind, 'public');
  assert.equal(find(list, 'NODE_ENV').value, 'development');
  assert.equal(find(list, 'DATABASE_URL').format, 'url(postgres)');
  assert.deepEqual(
    list.map((e) => e.name),
    [...list.map((e) => e.name)].sort(),
  );
});

test('propósito, solo-ejemplo y solo-env', () => {
  const list = describeEnv({ env, example });
  assert.equal(find(list, 'DATABASE_URL').purpose, 'Conexión a la base de datos');
  assert.equal(find(list, 'PORT').purpose, 'Puerto HTTP');
  assert.equal(find(list, 'JWT_SECRET').purpose, null);
  const only = find(describeEnv({ env: 'A=1\n', example: 'B=2\n' }), 'A');
  assert.deepEqual([only.sources, only.required], [['env'], false]);
  const ex = find(describeEnv({ env: 'A=1\n', example: 'WORKERS=2\n' }), 'WORKERS');
  assert.deepEqual([ex.sources, ex.required, ex.value], [['example'], true, '2']);
  // Fail-closed (revisión): valores cortos con nombre inocuo no se muestran.
  for (const line of ['ADMIN=hunter2', 'DB_PW=Passw0rd', 'B=2', 'CODE=123456'])
    assert.equal(describeEnv({ env: `${line}\n` })[0]?.kind, 'secret', line);
  assert.equal(find(describeEnv({ env: 'NODE_ENV=production\nLOG_LEVEL=debug\n' }), 'LOG_LEVEL').kind, 'public');
  assert.equal(find(describeEnv({ example: 'API_KEY=changeme\nHOST=<your host>\n' }), 'API_KEY').kind, 'secret');
  assert.equal(find(describeEnv({ example: 'HOST=<your host>\n' }), 'HOST').kind, 'public');
  // El propósito solo sale del ejemplo: un comentario del .env real puede contener una credencial.
  assert.equal(find(describeEnv({ env: '# pass: hunter2\nA=1\n' }), 'A').purpose, null);
  assert.equal(find(describeEnv({ example: '# usado para X\nA=\n' }), 'A').purpose, 'usado para X');
});

test('parseEnv: comillas, export, CRLF, inline, inválidas, último gana', () => {
  const p = parseEnv('export A="x y" # c1\r\nB=\'q # no\'\r\nC=val # inline\n1BAD=z\nnope\nD="a\\nb"\nA=ultimo\n');
  const m = Object.fromEntries(p.map((e) => [e.name, e.value]));
  assert.deepEqual(m, { B: 'q # no', C: 'val', D: 'a\\nb', A: 'ultimo' });
  assert.equal(p.find((e) => e.name === 'C')?.comment, 'inline');
});

test('clasificación fail-closed por valor', () => {
  const hi = rand(30);
  const list = describeEnv({
    env: `INNOCUOUS=${hi}\nHOMEPAGE=https://u:${rand(8)}@example.org/x\nAPI_BASE=http://localhost:8080/api\nLOCAL=http://localhost:3000/?t=1\nTEXT=hello world value\n`,
  });
  assert.equal(find(list, 'INNOCUOUS').kind, 'secret');
  assert.equal(find(list, 'HOMEPAGE').kind, 'secret');
  assert.equal(find(list, 'HOMEPAGE').format, 'url(https)');
  assert.equal(find(list, 'API_BASE').kind, 'public');
  assert.equal(find(list, 'API_BASE').value, 'http://localhost:8080/api');
  assert.equal(find(list, 'LOCAL').kind, 'secret');
  assert.equal(find(list, 'TEXT').kind, 'secret');
});

test('ninguna salida contiene valores secretos ni su longitud', () => {
  const list = describeEnv({ env, example });
  const out = JSON.stringify(list) + renderSafeEnv(list);
  for (const s of [
    JWT,
    APIKEY,
    DB,
    'synthetic_pw_9f3k',
    'synthetic_user',
    'db.internal',
    '5432',
    JWT.slice(0, 8),
    APIKEY.slice(0, 12),
  ])
    assert.ok(!out.includes(s), s);
  for (const e of list.filter((x) => x.kind === 'secret')) {
    assert.ok(!/length|len/i.test(e.format ?? ''));
  }
  assert.ok(!out.includes(String(JWT.length)));
});

test('scanText no reporta placeholders y redactSecrets es idempotente sobre el render', () => {
  const rendered = renderSafeEnv(describeEnv({ env, example }));
  assert.deepEqual(scanText(rendered), []);
  assert.equal(redactSecrets(rendered), rendered);
  assert.deepEqual(scanText('JWT_SECRET=__FOKER_SECRET_JWT_SECRET__'), []);
  // El placeholder no exime un valor que solo lo contiene como prefijo (evasión del gate de secretos).
  const tail = `${'Zq9'}${Math.random().toString(36).slice(2)}Xr7Lm2Pw8`;
  assert.notDeepEqual(scanText(`password="__FOKER_SECRET_A__${tail}"`), []);
  assert.ok(rendered.endsWith('\n'));
  assert.match(rendered, /# Conexión a la base de datos\nDATABASE_URL=__FOKER_SECRET_DATABASE_URL__\n/);
});
