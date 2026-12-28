// The private beta (docs/development.md) publishes for real, so what matters is that it can only reach this machine.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  alive,
  own,
  projectFiles,
  publishing,
  publishOrder,
  registryConfig,
  stamp,
} from '../../../scripts/private-beta.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'foker-beta-'));

describe('private beta', () => {
  it('asks only this computer if the registry is on, and follows it nowhere else', async () => {
    for (const port of [0, 65536, 1.5, Number.NaN, '4873@example.test', '80/../x'])
      await expect(alive(port as number)).rejects.toThrow('invalid port');
    const asked: string[] = [];
    const listen = (answer: RequestListener) =>
      new Promise<Server>((done) => {
        const server = createServer(answer).listen(0, '127.0.0.1', () => done(server));
      });
    const port = (server: Server) => (server.address() as AddressInfo).port;
    const other = await listen((q, r) => {
      asked.push(String(q.url));
      r.end();
    });
    const good = await listen((_, r) => r.end('{}'));
    const away = await listen((_, r) => r.writeHead(302, { location: `http://127.0.0.1:${port(other)}/` }).end());
    try {
      expect(await alive(port(good))).toBe(true);
      expect(await alive(port(away))).toBe(false);
      expect(asked).toEqual([]);
    } finally {
      for (const server of [other, good, away]) server.close();
    }
  });
  it('stamps the manifests and the crates with one prerelease version', () => {
    const dir = temp();
    mkdirSync(join(dir, 'packages', 'cli'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{\n  "version": "1.2.3"\n}\n');
    writeFileSync(join(dir, 'packages', 'cli', 'package.json'), '{\n  "version": "1.2.3"\n}\n');
    writeFileSync(join(dir, 'Cargo.toml'), '[workspace.package]\nversion = "1.2.3"\n');
    expect(() => stamp(dir, '1.2.4')).toThrow('not a prerelease');
    expect(stamp(dir, '1.2.4-beta.1')).toBe('1.2.3');
    for (const file of ['package.json', 'packages/cli/package.json', 'Cargo.toml'])
      expect(readFileSync(join(dir, file), 'utf8')).toContain('"1.2.4-beta.1"');
  });
  it('publishes each package after the ones it needs and refuses unknown files', () => {
    const files = ['cli', 'core-linux-x64-gnu', 'core', 'install', 'schemas'].map((n) => `foker-${n}-1.0.0-beta.1.tgz`);
    const order = publishOrder(files, '1.0.0-beta.1');
    expect(order).toHaveLength(files.length);
    expect(order[0]).toContain('schemas');
    expect(order.at(-1)).toContain('install');
    expect(() => publishOrder([...files, 'other-1.0.0.tgz'], '1.0.0-beta.1')).toThrow('unexpected tarballs');
  });
  it('gives npm a home of its own, whatever the environment says', () => {
    const dir = temp();
    const env = own(dir);
    for (const name of ['HOME', 'npm_config_userconfig', 'npm_config_globalconfig', 'npm_config_cache'])
      expect(env[name], name).toContain(join(dir, 'registry'));
    expect(existsSync(join(dir, 'registry'))).toBe(true);
  });
  it('publishes to the loopback address whatever a folder above or a proxy says', () => {
    const above = temp();
    writeFileSync(join(above, 'package.json'), '{}');
    writeFileSync(join(above, '.npmrc'), '@foker:registry=http://127.0.0.1:9/\nregistry=http://127.0.0.1:9/\n');
    const before = process.env['http_proxy'];
    process.env['http_proxy'] = 'http://127.0.0.1:9/';
    try {
      const { cwd, env, args } = publishing(join(above, 'beta'), 4999);
      expect(Object.keys(env).filter((name) => /proxy/i.test(name) && !/^no_proxy$/i.test(name))).toEqual([]);
      for (const key of ['registry', '@foker:registry']) {
        const read = spawnSync('npm', ['config', 'get', key, ...args], {
          cwd,
          env,
          encoding: 'utf8',
          shell: process.platform === 'win32',
        });
        expect(read.stdout.trim(), key).toBe('http://127.0.0.1:4999/');
      }
    } finally {
      if (before === undefined) delete process.env['http_proxy'];
      else process.env['http_proxy'] = before;
    }
  }, 60_000);

  it('sends every package manager of the project to the loopback address', () => {
    const files: Record<string, string> = projectFiles(4999);
    for (const name of ['.npmrc', 'bunfig.toml', '.yarnrc.yml']) {
      const hosts = files[name]?.match(/https?:\/\/[^/"\s]+/g);
      expect(hosts, name).toEqual(['http://127.0.0.1:4999']);
    }
    // Only Foker's own packages can be published to it.
    expect(registryConfig('/x')).toMatch(/'\*\*':\n {4}access: \$all\n {4}publish: nobody/);
  });
});
