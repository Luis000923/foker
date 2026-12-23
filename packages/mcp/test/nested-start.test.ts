import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createFokerServer } from '../src/index.js';

describe('server started below the project root (#47)', () => {
  let root: string | undefined;
  let client: Client | undefined;
  afterEach(async () => {
    await client?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function instructions(startedIn?: string) {
    root = await mkdtemp(join(tmpdir(), 'foker-mcp-nested-'));
    const server = await createFokerServer({ root, stderr: () => {}, ...(startedIn ? { startedIn } : {}) });
    client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client.getInstructions();
  }

  it('tells the model to open the agent at the root', async () => {
    const text = await instructions('packages/web');
    expect(text).toContain('"packages/web"');
    expect(text).toContain('project root');
  });
  it('costs nothing when the session starts at the root', async () => {
    expect(await instructions()).toBeUndefined();
  });
});
