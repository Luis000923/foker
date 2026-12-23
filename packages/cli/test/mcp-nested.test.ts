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
  const rootName = (cwd: string, flag: string) => {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'foker_status', arguments: {}, _meta: meta },
    };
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
  it('serves the project root, and an explicit directory as written', async () => {
    const nested = join(root, 'packages', 'web');
    expect(await rootName(nested, '.')).toContain(`"root_name":"${root.split(/[\\/]/).at(-1)}"`);
    expect(await rootName(root, 'packages/web')).toContain('"root_name":"web"');
  });
});
