/** Issue #47: `foker mcp --root .` started below the project root. */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-mcp-root-'));
  await mkdir(join(root, 'packages', 'web'), { recursive: true });
  await writeFile(join(root, 'foker.config.yaml'), 'version: 1\n');
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe('mcp --root . from a subdirectory (#47)', () => {
  const answer = (cwd: string, flag: string, request: unknown) => {
    // stdin stays open until the answer arrives: closing it first ends the server.
    return new Promise<string>((done) => {
      const child = spawn(process.execPath, [bin, 'mcp', '--root', flag], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('\n')) child.kill();
      });
      child.on('close', () => done(out));
      child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  };
  const rootName = (cwd: string, flag: string) =>
    answer(cwd, flag, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'foker_status',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
  it('says so when the directory is another git repository served as the parent project', async () => {
    const other = join(root, 'vendor', 'other');
    await mkdir(join(other, '.git'), { recursive: true });
    const discover = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    };
    const instructions = (cwd: string) => answer(cwd, '.', discover);
    expect(await instructions(other)).toContain('another git repository');
    expect(await instructions(join(root, 'packages', 'web'))).not.toContain('another git repository');
  });

  it('serves the project root, and an explicit directory as written', async () => {
    const nested = join(root, 'packages', 'web');
    expect(await rootName(nested, '.')).toContain(`"root_name":"${root.split(/[\\/]/).at(-1)}"`);
    expect(await rootName(root, 'packages/web')).toContain('"root_name":"web"');
  });
});
