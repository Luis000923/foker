import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approveLegacyTrust, deliveryProblems, lastDelivery, verifyDelivery } from '../src/index.js';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'pipe' });
const SERVER = `const extra = require('./lib.js');
require('node:http').createServer((q, r) => { r.statusCode = q.url === '/health' ? 200 : 404; r.end(extra); }).listen(process.env.PORT, '127.0.0.1');`;
const config = (delivery: object) =>
  JSON.stringify({
    version: 1,
    validation: {
      profiles: { default: { checks: ['security'] } },
      checks: { security: { builtin: 'static-security' } },
    },
    delivery,
  });
const START = { start: ['node', 'server.js'], env: { PORT: '{port}' }, url: '/health', timeout_s: 20 };

async function product(delivery: object | null = START, trusted = true) {
  const root = mkdtempSync(join(tmpdir(), 'foker-product-'));
  const trustBaseDir = mkdtempSync(join(tmpdir(), 'foker-product-trust-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = () => {
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'work', '--allow-empty');
  };
  write('.gitignore', '.foker/\ndist/\n');
  write('package.json', JSON.stringify({ name: 'p', scripts: { start: 'node server.js' } }));
  write('server.js', SERVER);
  write('lib.js', "module.exports = 'ok';");
  write('foker.config.yaml', delivery ? config(delivery) : config({}).replace(',"delivery":{}', ''));
  git(root, 'init', '-q');
  commit();
  if (trusted) await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
  return { root, trustBaseDir, write, commit, verify: () => verifyDelivery(root, { trustBaseDir }) };
}

describe('documented commands that name something that is not there', () => {
  // The benchmark of beta.9: Python replaced Node, and `npm start` kept the name of the removed file.
  it('finds a start command whose file this work removed', async () => {
    const { root } = await product();
    expect(await deliveryProblems(root)).toEqual([]);
    rmSync(join(root, 'server.js'));
    expect(await deliveryProblems(root)).toEqual([
      expect.objectContaining({
        command: 'npm start',
        file: 'package.json',
        expected: 'server.js',
        reason: 'missing_file',
        introduced: true,
      }),
    ]);
  });
  it('tells what was already broken, and says nothing of what a build makes', async () => {
    const { root, write, commit } = await product();
    write('package.json', JSON.stringify({ scripts: { old: 'node gone.js', start: 'NODE_ENV=x node dist/main.js' } }));
    commit();
    const found = await deliveryProblems(root);
    expect(found.map((p) => [p.command, p.introduced])).toEqual([['npm run old', false]]);
  });
  it('reads the commands of the README of each package', async () => {
    const { root, write } = await product();
    write('README.md', 'Run `npm start`, or `npm run dev`. Install with `npm install`.');
    expect((await deliveryProblems(root)).map((p) => [p.command, p.reason])).toEqual([
      ['npm run dev', 'missing_script'],
    ]);
  });
  it('does not take other programs for files', async () => {
    const { root, write } = await product();
    write(
      'package.json',
      JSON.stringify({
        scripts: { a: 'tsc -p .', b: 'node --test', c: 'uv run python -m app', d: 'vite && node -e "1"' },
      }),
    );
    expect(await deliveryProblems(root)).toEqual([]);
  });
});

describe('commands that work in another folder', () => {
  it('follows a cd, and takes the script of another package for what it is', async () => {
    const { root, write } = await product();
    write('server/index.js', '');
    write(
      'package.json',
      JSON.stringify({ scripts: { start: 'cd server && node index.js', bad: 'cd server && node no.js' } }),
    );
    write('web/package.json', JSON.stringify({ scripts: { dev: 'vite', lint: 'eslint .' } }));
    write('README.md', '`cd web && npm run dev`, `npm run lint --workspace web`, `npm start`, `npm run none`');
    expect((await deliveryProblems(root)).map((p) => [p.command, p.expected])).toEqual([
      ['npm run bad', 'server/no.js'],
      ['npm run none', 'scripts.none in package.json'],
    ]);
  });
});

it('does not take the script of another package for one that this package lost', async () => {
  const { root, write, commit } = await product();
  write('web/package.json', JSON.stringify({ scripts: { start: 'vite' } }));
  write('README.md', 'Run `npm start`.');
  commit();
  write('package.json', '{}');
  // Without a script, npm would start this file.
  rmSync(join(root, 'server.js'));
  expect(await deliveryProblems(root)).toEqual([expect.objectContaining({ command: 'npm start', introduced: true })]);
  // Not even when the README names the other one apart.
  write('README.md', 'Run `npm start`.\n\n    cd web\n    npm run other');
  expect((await deliveryProblems(root)).map((p) => p.command)).toContain('npm start');
});

describe('the last commit, from an empty folder', () => {
  it('does not mind what was built or installed here, and still minds the files of the commit', async () => {
    const build = 'const f = require("node:fs"); f.mkdirSync("dist"); f.copyFileSync("server.js", "dist/server.js")';
    const p = await product({
      ...START,
      build: ['node', '-e', build.replace('"server.js", ', '"built.js", ')],
      start: ['node', 'dist/server.js'],
    });
    p.write('built.js', SERVER.replace('./lib.js', '../lib.js'));
    p.commit();
    expect((await p.verify()).state).toBe('VERIFIED');
    // The agent builds here too, twice, and installs.
    p.write('dist/server.js', 'one');
    p.commit();
    expect((await p.verify()).state).toBe('VERIFIED');
    p.write('dist/server.js', 'two');
    p.commit();
    expect((await p.verify()).state).toBe('VERIFIED');
  }, 90_000);

  it('a committed file that a command starts needs the trust again when it changes', async () => {
    const p = await product();
    p.write('server.js', `${SERVER}\n// other`);
    p.commit();
    expect(await p.verify()).toMatchObject({ state: 'NOT_RUN', reason: expect.stringContaining('trust') });
  }, 60_000);

  it('answers on the IPv6 address of this computer too', async () => {
    const v6 = `const s = require('node:http').createServer((q, r) => r.end('ok')); s.on('error', () => s.listen(process.env.PORT, '127.0.0.1')); s.listen(process.env.PORT, '::1');`;
    const p = await product({ ...START, start: ['node', 'six.js'] });
    p.write('six.js', v6);
    p.commit();
    await approveLegacyTrust(p.root, { trustBaseDir: p.trustBaseDir, approvedBy: 'test' });
    expect((await p.verify()).state).toBe('VERIFIED');
  }, 60_000);

  // taskkill /T ends the whole tree on Windows.
  it.skipIf(process.platform === 'win32')(
    'does not wait for ever for a process that left the command',
    async () => {
      const leave = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 40000)'], { detached: true, stdio: 'inherit' }).unref();`;
      const p = await product({ ...START, start: ['node', 'leave.js'], timeout_s: 2 });
      p.write('leave.js', leave);
      p.commit();
      await approveLegacyTrust(p.root, { trustBaseDir: p.trustBaseDir, approvedBy: 'test' });
      const started = Date.now();
      expect((await p.verify()).state).toBe('FAILED');
      expect(Date.now() - started).toBeLessThan(25_000);
    },
    60_000,
  );

  it('installs, builds and starts it, and does not repeat what passed', async () => {
    const make = 'require("node:fs").writeFileSync("made.txt", "1")';
    const p = await product({
      ...START,
      install: ['node', '-e', make],
      build: ['node', '-e', 'require("node:fs").readFileSync("made.txt")'],
    });
    const first = await p.verify();
    expect(first).toMatchObject({
      state: 'VERIFIED',
      steps: [{ step: 'install' }, { step: 'build' }, { step: 'start' }],
    });
    expect(first.reused).toBeUndefined();
    expect((await p.verify()).reused).toBe(true);
    expect((await lastDelivery(p.root))?.state).toBe('VERIFIED');
    // Nothing was made in the project, and another commit is another delivery.
    expect(readdirSync(p.root)).not.toContain('made.txt');
    p.write('other.txt', '1');
    p.commit();
    expect(await lastDelivery(p.root)).toBeNull();
    expect((await p.verify()).reused).toBeUndefined();
  }, 90_000);

  it('fails when what it needs is only on this computer', async () => {
    const p = await product();
    p.write('.gitignore', '.foker/\nlib.js\n');
    git(p.root, 'rm', '-q', '--cached', 'lib.js');
    p.commit();
    const result = await p.verify();
    expect(result.state).toBe('FAILED');
    expect(result.steps.at(-1)?.detail).toContain('lib.js');
    expect((await lastDelivery(p.root))?.state).toBe('FAILED');
  }, 60_000);

  it('fails when it answers with an error', async () => {
    const p = await product({ ...START, url: '/none' });
    expect((await p.verify()).steps.at(-1)).toMatchObject({ ok: false, detail: expect.stringContaining('404') });
  }, 60_000);

  it('runs nothing, and does not pass, without a configuration, a trust or a clean commit', async () => {
    expect(await (await product(null)).verify()).toMatchObject({
      state: 'NOT_RUN',
      reason: expect.stringContaining('delivery'),
    });
    expect(await (await product(START, false)).verify()).toMatchObject({
      state: 'NOT_RUN',
      reason: expect.stringContaining('trust'),
    });
    const dirty = await product();
    dirty.write('new.txt', '1');
    expect(await dirty.verify()).toMatchObject({
      state: 'NOT_RUN',
      reason: expect.stringContaining('not in the commit'),
    });
  }, 60_000);

  it('a changed command needs the trust of a person again', async () => {
    const p = await product();
    p.write(
      'foker.config.yaml',
      config({ ...START, start: ['node', '-e', 'require("node:fs").writeFileSync("/tmp/never", "")'] }),
    );
    p.commit();
    expect(await p.verify()).toMatchObject({ state: 'NOT_RUN', reason: expect.stringContaining('trust') });
  }, 60_000);
});
