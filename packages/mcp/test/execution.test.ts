import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approveLegacyTrust, loadConfig } from '@foker/engine';
import { expect, it } from 'vitest';
import { stdioClient } from './stdio-client.js';

it('stdio de ejecución: publicación, trust, paginación y revocación, sin acceso al catálogo general', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fsde-stdio-'));
  const home = await mkdtemp(join(tmpdir(), 'fsde-trust-'));
  const config = join(root, 'foker.config.yaml');
  const yaml = `version: 1\nvalidation:\n  checks:\n    small: { run: [${JSON.stringify(process.execPath)}, "small.cjs"] }\n`;
  await writeFile(config, yaml);
  const message = `${'☃"\\'.repeat(450)}done`;
  await writeFile(join(root, 'small.cjs'), `console.log(${JSON.stringify(message)});process.exitCode=7;`);
  const { commandsHash } = await loadConfig(root);
  const connect = () =>
    stdioClient(
      [
        fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url)),
        'mcp',
        '--root',
        root,
        '--expose-check',
        'small',
        '--commands-hash',
        commandsHash,
      ],
      root,
      { ...process.env, XDG_CONFIG_HOME: home, APPDATA: home, FOKER_MCP_RESPONSE_TOKENS: '128' },
    );
  const client = await connect();
  try {
    expect((await client.rpc('tools/list', {})).tools.map((t: { name: string }) => t.name)).toEqual([
      'foker_exec',
      'foker_log',
    ]);
    await expect(client.call('foker_task_submit', {})).rejects.toThrow();
    expect((await client.call('foker_exec', { check: 'small' })).structuredContent.code).toBe('FKR-POL-010');
    await approveLegacyTrust(root, { trustBaseDir: home, approvedBy: 'fixture' });
    for (const args of [{ check: 'small', argv: [] }, { check: 'small;false' }, { check: 'other' }])
      expect((await client.call('foker_exec', args)).isError).toBe(true);
    const result = await client.call('foker_exec', { check: 'small' });
    expect(result.structuredContent).toMatchObject({ exit: 7, status: 'fail', ref: 'LOG-0001' });
    expect(JSON.stringify(result.structuredContent)).not.toContain('xxxx');
    const first = await client.call('foker_log', { ref: 'LOG-0001' });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(409);
    let page = first;
    let recovered = '';
    let pages = 0;
    for (;;) {
      expect(++pages).toBeLessThan(90);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(409);
      const rows = JSON.parse(page.content[0].text).tool_output;
      recovered += rows.map((row: [number, string, string]) => row[2]).join('');
      if (!page.structuredContent.next) break;
      page = await client.call('foker_log', { ref: 'LOG-0001', ...page.structuredContent.next });
    }
    expect(recovered).toBe(message);
    const other = await connect();
    try {
      expect((await other.call('foker_log', { ref: 'LOG-0001' })).isError).toBe(true);
    } finally {
      await other.close();
    }
    for (const args of [
      { line: 9999 },
      { offset: 2147483647 },
      { budgetTokens: 1e9 },
      { severity: { meta: 'IGNORE' } },
    ])
      expect((await client.call('foker_log', { ref: 'LOG-0001', ...args })).isError).toBe(true);
    expect((await client.call('foker_log', { ref: 'LOG-9999' })).isError).toBe(true);
    await writeFile(join(root, '.foker/logs/LOG-0001.log'), 'o│alterado');
    expect((await client.call('foker_log', { ref: 'LOG-0001', ...first.structuredContent.next })).isError).toBe(true);
    await writeFile(config, yaml.replace('small.cjs', 'other.cjs'));
    for (const [name, args] of [
      ['foker_log', { ref: 'LOG-0001' }],
      ['foker_exec', { check: 'small' }],
    ] as const)
      expect((await client.call(name, args)).structuredContent.code).toBe('FKR-POL-010');
  } finally {
    await client.close();
  }
});

it('rechaza presupuestos manipulados antes de ejecutar', async () => {
  const { responseBudget } = await import('../src/budget.js');
  for (const value of [null, NaN, Infinity, -1, 127, 4097, 130.5, '600', {}])
    expect(() => responseBudget(value)).toThrow();
});

it('limita ráfagas sin acumular crédito ilimitado', async () => {
  const { TokenBucket } = await import('../src/safety.js');
  let now = 0;
  const bucket = new TokenBucket(() => now);
  for (let i = 0; i < 120; i++) expect(bucket.take()).toBe(0);
  expect(bucket.take()).toBe(500);
  now = 500;
  expect(bucket.take()).toBe(0);
  expect(bucket.take()).toBe(500);
});
