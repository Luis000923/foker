import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BLOCKED_PORTS as HELPER_PORTS, listenFetchable } from '../../../scripts/lib/listen.mjs';
import { setMessageLanguage } from '../src/messages.js';
import {
  baselineMigration,
  buildRequest,
  compareWith,
  createPlan,
  parseScenarios,
  recordBaseline,
  scenariosPath,
  startMigration,
  verifyMigration,
} from '../src/migration/index.js';
import { BLOCKED_PORTS } from '../src/migration/ports.js';

const servers: Server[] = [];
const dirs: string[] = [];
let requests = 0;
afterAll(() => {
  for (const s of servers) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;

const listens = (port: number, host: string) =>
  new Promise<boolean>((done) => {
    const socket = createSocket().once('error', () => done(false));
    socket.listen(port, host, () => socket.close(() => done(true)));
  });
const ipv6 = await listens(0, '::1');
const hosts: string[] = HOSTS.filter((h) => h !== '[::1]' || ipv6);

async function app(body = 'Hi', listenOn = '127.0.0.1'): Promise<number> {
  const { server, port } = await listenFetchable(
    () =>
      createServer((_q, r) => {
        requests++;
        r.setHeader('content-type', 'text/html').end(`<h1>${body}</h1>`);
      }),
    { host: listenOn },
  );
  servers.push(server);
  return port;
}
const url = async () => `http://127.0.0.1:${await app()}`;

/** A port where nothing listens, that fetch can open. */
async function closed(host: string): Promise<number> {
  const { server, port } = await listenFetchable(() => createServer(), { host });
  await new Promise((done) => server.close(done));
  return port;
}

/** Every file below a folder with its content, to show that a refusal wrote nothing. */
const contents = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => `${join(e.parentPath, e.name)}\n${readFileSync(join(e.parentPath, e.name), 'base64')}`)
    .sort();

const SCENARIOS = (id: string, covers: string) =>
  `schema_version: 1\nmigration: ${id}\nscenarios:\n  - { id: home, covers: [${covers}], steps: [{ path: "/" }] }\n`;

describe('ports that fetch refuses', () => {
  it('has the same list as this runtime, and as the helper of scripts and tests', async () => {
    // A dispatcher that fails at once: a blocked port is refused before it, and nothing is ever connected.
    const dispatcher = {
      dispatch() {
        throw new Error('dispatched');
      },
    };
    const refused: number[] = [];
    for (let first = 0; first < 65_536; first += 256)
      await Promise.all(
        Array.from({ length: 256 }, (_, i) =>
          fetch(`http://127.0.0.1:${first + i}/`, { dispatcher } as never).catch((error: Error) => {
            if ((error.cause as Error).message === 'bad port') refused.push(first + i);
          }),
        ),
      );
    // Port 0 is in the standard and nothing can listen on it; undici does not name it `bad port`.
    expect([0, ...refused.sort((a, b) => a - b)]).toEqual([...BLOCKED_PORTS]);
    expect([...HELPER_PORTS]).toEqual([...BLOCKED_PORTS]);
  }, 60_000);

  it('keeps a rejected server open while it asks for another, then closes it', async () => {
    const made: Server[] = [];
    const open: boolean[] = [];
    let asked = 0;
    const { server, port } = await listenFetchable(
      () => {
        open.push(...made.map((s) => s.listening));
        const next = createServer();
        made.push(next);
        return next;
      },
      { blocked: () => asked++ < 3 },
    );
    servers.push(server);
    expect(made).toHaveLength(4);
    expect(open).toEqual([true, true, true, true, true, true]);
    expect(made.map((s) => s.listening)).toEqual([false, false, false, true]);
    expect((server.address() as { port: number }).port).toBe(port);
  });

  it('gives up after a fixed number of attempts, and leaves nothing open', async () => {
    const made: Server[] = [];
    const create = () => {
      const next = createServer();
      made.push(next);
      return next;
    };
    await expect(listenFetchable(create, { attempts: 3, blocked: () => true })).rejects.toThrow(
      /no port that fetch can open after 3 attempts; refused: \d+, \d+, \d+/,
    );
    expect(made.map((s) => s.listening)).toEqual([false, false, false]);
  });

  it('does not give a port that is really blocked', async ({ skip }) => {
    const taken = [6000, 6566, 10080];
    let first: number | undefined;
    for (const p of taken) if (await listens(p, '127.0.0.1')) first ??= p;
    skip(first === undefined, `ports ${taken.join(', ')} are busy on this machine`);
    const { server, port } = await listenFetchable(() => createServer(), { first: [first as number] });
    servers.push(server);
    expect(BLOCKED_PORTS.has(port)).toBe(false);
  });

  it('serves many servers at once, each on its own port', async () => {
    const ports = await Promise.all(Array.from({ length: 100 }, () => app()));
    expect(new Set(ports).size).toBe(100);
    expect(ports.filter((p) => BLOCKED_PORTS.has(p))).toEqual([]);
  });

  it('refuses a blocked address before any request, and writes nothing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'foker-ports-'));
    dirs.push(home);
    const root = join(home, 'app');
    mkdirSync(root);
    writeFileSync(join(root, 'index.php'), '<?php ?><h1>Hi</h1>');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
    ])
      execFileSync('git', args, { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: root });
    const plan = await createPlan(root, buildRequest('PHP a Laravel', {}));
    const work = (await startMigration(root, undefined)).migration.workspace?.path as string;
    dirs.push(work);
    const covers = plan.inventory.components.map((c) => c.id).join(', ');
    writeFileSync(join(work, scenariosPath(plan.id)), SCENARIOS(plan.id, covers));
    const good = await url();

    const refusedWithoutTrace = async (run: () => Promise<unknown>, side: string) => {
      const before = [contents(root), contents(work)];
      const sent = requests;
      await expect(run()).rejects.toMatchObject({
        code: 'FKR-INP-001',
        message: expect.stringMatching(new RegExp(`--${side}: .*6000.*--${side} http://127\\.0\\.0\\.1:\\d+`)),
      });
      expect(requests).toBe(sent);
      expect([contents(root), contents(work)]).toEqual(before);
    };
    for (const host of HOSTS) {
      const blocked = `http://${host}:6000`;
      await refusedWithoutTrace(() => baselineMigration(work, undefined, blocked), 'source-url');
      await refusedWithoutTrace(
        () => verifyMigration(work, undefined, { sourceUrl: blocked, targetUrl: good }),
        'source-url',
      );
    }
    await baselineMigration(work, undefined, good);
    for (const host of HOSTS)
      await refusedWithoutTrace(
        () => verifyMigration(work, undefined, { targetUrl: `http://${host}:6000` }),
        'target-url',
      );
    // A blocked target: the source of the same command is not recorded either.
    await refusedWithoutTrace(
      () => verifyMigration(work, undefined, { sourceUrl: good, targetUrl: 'http://127.0.0.1:6000' }),
      'target-url',
    );

    setMessageLanguage('en');
    await expect(baselineMigration(work, undefined, 'http://localhost:6000')).rejects.toThrow(
      /fetch does not allow connections to port 6000 .* for example 8080/,
    );
    setMessageLanguage('es');
  }, 60_000);

  const file = parseScenarios(SCENARIOS('MIG-0001', 'C01'));

  it.each(hosts)('says why nothing answered on %s', async (host) => {
    const name = host.replace(/[[\]]/g, '');
    const good = new URL(`http://${host}:${await app('Hi', name === 'localhost' ? '127.0.0.1' : name)}`);
    const nobody = new URL(`http://${host}:${await closed(name === '::1' ? '::1' : '127.0.0.1')}`);
    const baseline = await recordBaseline(file, good);
    const [result] = await compareWith(file, baseline, nobody, async () => undefined);
    expect(result?.differences).toMatchObject([{ field: 'connection', migrated: 'TypeError (ECONNREFUSED)' }]);
  });

  it.skipIf(!ipv6)('has an IPv6 loopback to test with', () => expect(hosts).toContain('[::1]'));

  it('never follows a redirect to a blocked port', async () => {
    const moved = async (location: string) => {
      const { server, port } = await listenFetchable(() =>
        createServer((_q, r) => r.writeHead(302, { location }).end()),
      );
      servers.push(server);
      return new URL(`http://127.0.0.1:${port}`);
    };
    const original = await moved('/done');
    const baseline = await recordBaseline(file, original);
    const compare = async (location: string) =>
      (await compareWith(file, baseline, await moved(location), async () => undefined))[0]?.differences;
    // An address of this computer counts by its path, as any other port of it does.
    expect(await compare('http://127.0.0.1:6000/done')).toEqual([]);
    expect(await compare('http://other.example.test:6000/done')).toMatchObject([
      { field: 'location', migrated: 'http://other.example.test:6000/done' },
    ]);
  });
});
