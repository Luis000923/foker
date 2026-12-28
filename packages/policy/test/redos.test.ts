import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkDependencies,
  classifySource,
  type FetchLike,
  redactSecrets,
  resolveSanitizerSettings,
  sanitizeCommitMessage,
  scanSecurity,
  scanText,
} from '@foker/policy';
import { describe, expect, it } from 'vitest';
import { isRegistryTarball, parseYarnField } from '../src/dependencies/parsers.js';

const BOUND_MS = 2000;
const timed = (fn: () => unknown): number => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

describe('isRegistryTarball / classifySource', () => {
  const legacy = /\/-\/[^/]+\.tgz(?:[#?].*)?$/;
  it.each([
    'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
    'https://registry.npmjs.org/a/-/a-1.0.0.tgz#sha1abc',
    'https://registry.npmjs.org/a/-/a-1.0.0.tgz?x=1/y',
    'https://registry.npmjs.org/a/-/a.tgz.tgz',
    'https://example.com/a-1.0.0.tgz',
    'https://example.com/-/x/y.tgz',
    'https://example.com/-/a.tgz\nb',
    'https://example.com/-/a.tgz#x\ny',
    'https://example.com/-/.tgz',
    'https://example.com/-/a.tgzx',
  ])('matches the legacy regex on %j', (url) => {
    expect(isRegistryTarball(url)).toBe(legacy.test(url));
  });

  it('keeps classification contracts', () => {
    expect(classifySource('https://registry.npmjs.org/a/-/a-1.0.0.tgz')).toBe('registry');
    expect(classifySource('https://example.com/a.tgz')).toBe('tarball');
  });

  it('is linear on adversarial input', () => {
    const inputs = ['/-/'.repeat(30_000), `/-/${'a.tgz#'.repeat(10_000)}\n`, `/-/${'.tgz'.repeat(20_000)}x`];
    for (const input of [
      ...inputs,
      `https://r/${'a/-/'.repeat(100_000)}`,
      `https://r/${'h/-/a'.repeat(100_000)}.tgz/x`,
    ])
      expect(timed(() => isRegistryTarball(input))).toBeLessThan(BOUND_MS);
  });
});

describe('parseYarnField', () => {
  const legacy = /^ {2}([A-Za-z]+)\s+"?([^"]*)"?\s*$/;
  it.each([
    '  version "1.2.3"',
    '  version 1.2.3',
    '  resolved "https://x/y.tgz#abc"',
    '  integrity   sha512-abc==',
    '  name ""',
    '  name "a" b',
    '  name "a"   ',
    '  name "a',
    '  name',
    '  name   ',
    '   version "1"',
    '    x',
    '  1x "a"',
    '  a "b" "c"',
  ])('matches the legacy regex on %j', (line) => {
    const m = legacy.exec(line);
    expect(parseYarnField(line)).toEqual(m ? [m[1], m[2]] : null);
  });

  it('is linear on adversarial input', () => {
    for (const line of [`  key${' '.repeat(50_000)}"`, `  key "${' '.repeat(50_000)}" x`]) {
      expect(timed(() => parseYarnField(line))).toBeLessThan(BOUND_MS);
    }
  });
});

describe('secret and security rule hardening', () => {
  it('detects a slack webhook however the text writes its address', () => {
    const secret = 'aB3dE5fG7hJ9'.repeat(2);
    const path = ['T0ABCDEFG', 'B0ABCDEFG', secret].join('/');
    const encoded = encodeURIComponent(`https://hooks.slack.com/services/${path}`);
    for (const text of [
      `hooks.slack.com/services/${path}`,
      `https://hooks.slack.com/services/T${'A'.repeat(45)}/B0ABCDEFG/${secret}`,
      `http://hooks.slack.com/services/${path}`,
      `HTTPS://HOOKS.SLACK.COM/services/${path}`,
      `https://hooks.slack.com:443/services/${path}`,
      `https://hooks.slack-gov.com/services/${path}`,
      `https://hooks.slack.com/triggers/${path}`,
      `https://hooks.slack.com/workflows/T0ABCDEFG/A0ABCDEFG/123456789012345678/${secret}`,
      `{"url":"${`https://hooks.slack.com/services/${path}`.replaceAll('/', '\\/')}"}`,
      `https://proxy.test/?u=https://hooks.slack.com/services/${path}`,
      `https://proxy.test/?u=${encoded}`,
    ]) {
      expect(redactSecrets(text), text).not.toContain(secret);
      expect(scanText(text).map((f) => f.rule)).toContain('secret/slack-webhook');
    }
    for (const text of [
      'https://hooks.slack.com/services/T000/B000/short',
      'https://hooks.slack.com/services/',
      `https://api.slack.com/services/${path.toLowerCase()}`,
    ])
      expect(redactSecrets(text)).toBe(text);
    for (const part of ['hooks.slack.com/', 'hooks.slack.com/services/', '/services/a'])
      expect(timed(() => redactSecrets(part.repeat(40_000)))).toBeLessThan(BOUND_MS);
    expect(timed(() => redactSecrets(`hooks.slack.com/services/${'a'.repeat(400_000)}`))).toBeLessThan(BOUND_MS);
    expect(timed(() => redactSecrets(`hooks.slack.com/services/${'a/'.repeat(200_000)}`))).toBeLessThan(BOUND_MS);
  });
  it('still detects slack webhooks', () => {
    const path = `T${'A'.repeat(8)}/B${'B'.repeat(8)}/${'c'.repeat(24)}`;
    expect(scanText(`url=https://hooks.slack.com/services/${path}`).map((f) => f.rule)).toContain(
      'secret/slack-webhook',
    );
    expect(redactSecrets(`url=https://hooks.slack.com/services/${path}`)).not.toContain('c'.repeat(24));
  });

  it('scans placeholder-looking matches in linear time', () => {
    const text = `password = "${'<'.repeat(50_000)}"`;
    expect(timed(() => scanText(text))).toBeLessThan(BOUND_MS);
  });

  it('classifies test paths as before', () => {
    const file = (path: string) => ({ path, content: "eval('x')" });
    const withTest = scanSecurity([file('src/a.test.ts'), file('e2e/x.ts'), file('__tests__/x.ts')]);
    const prod = scanSecurity([file('src/a.ts')]);
    expect(withTest.length).toBeLessThanOrEqual(prod.length);
  });
});

describe('commit sanitizer whitespace tidy', () => {
  const clean = (message: string) => sanitizeCommitMessage(message, resolveSanitizerSettings({})).message;

  it('is linear on long runs of spaces', () => {
    expect(timed(() => clean(`fix: ${' '.repeat(50_000)}x`))).toBeLessThan(BOUND_MS);
    expect(timed(() => clean(`fix: a${' '.repeat(50_000)}b ( ${' '.repeat(50_000)}c`))).toBeLessThan(BOUND_MS);
  });
});

describe('license expressions', () => {
  const NOW = Date.parse('2026-11-23T12:00:00Z');
  const offline = { now: () => NOW, fetch: (() => expect.fail('fetch offline')) as unknown as FetchLike };
  const SHA = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  const withLicense = (license: string) => {
    const root = mkdtempSync(join(tmpdir(), 'foker-lic-'));
    mkdirSync(root, { recursive: true });
    const write = (p: string, v: unknown) => writeFileSync(join(root, p), JSON.stringify(v));
    write('package.json', { dependencies: { a: '1.0.0' } });
    writeFileSync(join(root, '.npmrc'), 'ignore-scripts=true\n');
    write('package-lock.json', {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { a: '1.0.0' } },
        'node_modules/a': { version: '1.0.0', integrity: SHA, license },
      },
    });
    return root;
  };
  const ids = async (license: string) =>
    (await checkDependencies(withLicense(license), { ...offline, policy: { allowed_licenses: ['MIT'] } })).findings.map(
      (f) => f.ruleId,
    );

  it('keeps OR/AND/WITH semantics', async () => {
    expect(await ids('(MIT OR GPL-3.0-only)')).toEqual([]);
    expect(await ids('MIT or Apache-2.0')).toEqual([]);
    expect(await ids('MIT AND Apache-2.0')).toEqual(['FKR-DEP-005']);
    expect(await ids('MIT WITH Exception')).toEqual([]);
    expect(await ids('GPL-3.0-only')).toEqual(['FKR-DEP-005']);
  });

  it('is linear on long whitespace runs', async () => {
    const t = performance.now();
    await ids(`MIT${' '.repeat(50_000)}x`);
    await ids(`MIT${' '.repeat(50_000)}AND${' '.repeat(50_000)}`);
    expect(performance.now() - t).toBeLessThan(2_000);
  });
});
