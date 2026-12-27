import { describe, expect, it } from 'vitest';
import { ENV_TEMPLATE_NAME_RE, realValues } from '../src/index.js';

describe('templates of environment variables', () => {
  it('only a name of a template is read as one', () => {
    for (const name of ['.env.example', '.env.testing.sample', 'env.template', '.ENV.EXAMPLE'])
      expect(ENV_TEMPLATE_NAME_RE.test(name), name).toBe(true);
    for (const name of ['.env', '.env.local', '.env.production', 'id_rsa.example', '.env.example.bak', 'example.env'])
      expect(ENV_TEMPLATE_NAME_RE.test(name), name).toBe(false);
  });

  it('accepts what a framework writes in its template', () => {
    const text = `APP_NAME=Laravel
APP_ENV=local
APP_KEY=
APP_DEBUG=true
APP_URL=http://localhost:8000

# PHP_CLI_SERVER_WORKERS=4
BCRYPT_ROUNDS=12
LOG_DEPRECATIONS_CHANNEL=null
DB_CONNECTION=sqlite
# DB_HOST=127.0.0.1
# DB_PASSWORD=
SESSION_DRIVER=database
SESSION_PATH=/
REDIS_CLIENT=phpredis
REDIS_PASSWORD=null
MAIL_FROM_ADDRESS="hello@example.com"
MAIL_FROM_NAME="\${APP_NAME}"
AWS_ACCESS_KEY_ID=
AWS_DEFAULT_REGION=us-east-1
export TURNOS=storage/turnos.json # where they are kept
API_TOKEN=<your token>
JWT_SECRET=change-me
# The secret key of Stripe, from the dashboard (https://example.com/keys, me@example.com)
MAIL_PASSWORD=\${SMTP_PASSWORD}
STRIPE_KEY=your_stripe_key
DATABASE_URL=postgres://<user>:<password>@localhost:5432/app
`;
    expect(realValues(text)).toEqual([]);
    expect(realValues(text.replaceAll('\n', '\r\n'))).toEqual([]);
    expect(realValues('')).toEqual([]);
  });

  it('names what may be real and never prints it', () => {
    for (const [line, where] of [
      ['DB_PASSWORD=hunter2', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD=secreto', 'DB_PASSWORD (line 1)'],
      ['APP_KEY=base64:3q2+7w8vK1mN0pQrStUvWxYz0123456789ABCDEFGHI=', 'APP_KEY (line 1)'],
      ['DB_PW=1234', 'DB_PW (line 1)'],
      ['ADMIN=hunter2', 'ADMIN (line 1)'],
      ['API_TOKEN=example9f3c1b', 'API_TOKEN (line 1)'],
      ['CACHE=x8Kq2LmZ9', 'CACHE (line 1)'],
      ['MAIL=ana@empresa.com', 'MAIL (line 1)'],
      ['DATABASE_URL=postgres://app:s3cr3t@localhost/app', 'DATABASE_URL (line 1)'],
      ['API=https://api.empresa.com', 'API (line 1)'],
      ['API=http://localhost/?k=1', 'API (line 1)'],
      ['# DB_PASSWORD=hunter2', 'DB_PASSWORD (line 1)'],
      ['# the old password: hunter2', 'line 1'],
      ['# api key = hunter2', 'line 1'],
      ['# passphrase=hunter2', 'line 1'],
      ['# password=hunter2XyZ9', 'line 1'],
      ['# db_password = sunshine', 'line 1'],
      ['# prod: Tr0ub4dorXy', 'line 1'],
      ['# Summer-2024!', 'line 1'],
      ['# prod db: Welcome@123', 'line 1'],
      ['# Pass@word', 'line 1'],
      ['DB_USER=root # Admin@123', 'DB_USER (line 1)'],
      ['# clave: sunshine', 'line 1'],
      ['# contraseña=girasol', 'line 1'],
      ['# PIN: 4821', 'line 1'],
      ['CLAVE=girasol', 'CLAVE (line 1)'],
      ['# sunshine is the prod pass', 'line 1'],
      ['DB_PASSWORD= # prod: Tr0ub4dorXy', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD="" # sunshine', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD=#sunshine', 'DB_PASSWORD (line 1)'],
      ['APP_NAME=Shop # old one hunter2', 'APP_NAME (line 1)'],
      ['DB_PASSWORD=$ecretPassw0rd', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD=<Tr0ub4dor&3>', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD=your-dog-rex', 'DB_PASSWORD (line 1)'],
      ['DB_PASSWORD=examplesunshine', 'DB_PASSWORD (line 1)'],
      ['just text', 'line 1'],
      ["KEY='two words' # comment", 'KEY (line 1)'],
      ['SECRET="unclosed', 'SECRET (line 1)'],
      ['A=<a> hunter2', 'A (line 1)'],
    ] as const) {
      expect(realValues(line), line).toEqual([where]);
    }
    expect(realValues(`OK=\nK=${['AKIA', 'Q3EGRT5YHB2WLM7N'].join('')}\n`)).toEqual(['K (line 2)']);
  });

  it('reads hostile text in linear time', () => {
    for (const line of [
      `A=${' '.repeat(60_000)}x`,
      `# ${'pass'.repeat(15_000)}`,
      `A=#${' #'.repeat(30_000)}\u2028x`,
      `# ${'pass: '.repeat(10_000)}`,
      Array.from({ length: 700 }, () => `K=change${'a'.repeat(72)}!`).join('\n'),
    ]) {
      const begun = performance.now();
      realValues(line);
      expect(performance.now() - begun, line.slice(0, 20)).toBeLessThan(1500);
    }
    expect(realValues('A=\n'.repeat(40_000))).toEqual(['too long for a template']);
  });
});
