// FSDE-P2-09: readLog perdía líneas emitidas durante la comprobación de revisión.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FokerError } from '@foker/core';
import { approveLegacyTrust, execCheck, loadConfig, readLog } from '@foker/engine';
import { afterEach, test, vi } from 'vitest';

const node = process.execPath;

async function fixture(lines: number) {
  const root = mkdtempSync(join(tmpdir(), 'foker-readlog-'));
  const trustBaseDir = mkdtempSync(join(tmpdir(), 'foker-trust-'));
  const script = `for(let i=1;i<=${lines};i++)console.log("linea "+i)`;
  writeFileSync(
    join(root, 'foker.config.yaml'),
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [t] }\n  checks:\n    t: ${JSON.stringify({ run: [node, '-e', script] })}\n`,
  );
  const loaded = await loadConfig(root);
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  const result = await execCheck(root, 't', { trustBaseDir, expectedCommandsHash: loaded.commandsHash });
  const revision = result.log.revision;
  assert.ok(revision);
  return { root, ref: result.ref, revision };
}

/** Retrasa `FileHandle.stat` (la comprobación de revisión) sin tocar el código de producción. */
async function delayStat(ms: number) {
  const probe = await open(process.execPath, 'r');
  const proto = Object.getPrototypeOf(probe) as { stat: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  const original = proto.stat;
  vi.spyOn(proto, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return original.apply(this, args);
  });
}

/** Falla en vez de colgarse: el defecto original no terminaba la iteración. */
function bounded<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('readLog no terminó (líneas perdidas)')), ms);
    }),
  ]);
}

// Descriptores abiertos: /proc/self/fd en Linux, /dev/fd en macOS; Windows no tiene equivalente de directorio.
const fdDir = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
const openFds = () => readdirSync(fdDir).length;

afterEach(() => {
  vi.restoreAllMocks();
});

test('P2-09: una revisión lenta no pierde líneas (reproducción determinista)', async () => {
  const { root, ref, revision } = await fixture(200);
  await delayStat(20);
  const { lines, matched } = await bounded(readLog(root, ref, { expectedRevision: revision }));
  assert.equal(matched, 200);
  assert.deepEqual(
    lines.map((l) => l.text),
    Array.from({ length: 200 }, (_, i) => `linea ${i + 1}`),
  );
});

test('P2-09: paginación completa sin pérdidas ni duplicados, con revisión lenta', async () => {
  const { root, ref, revision } = await fixture(97);
  await delayStat(5);
  const seen: number[] = [];
  for (let from = 1; ; from += 9) {
    const { lines } = await bounded(readLog(root, ref, { expectedRevision: revision, from, to: from + 8, limit: 9 }));
    if (!lines.length) break;
    assert.equal(lines[0]?.n, from);
    seen.push(...lines.map((l) => l.n));
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 97 }, (_, i) => i + 1),
  );
});

test('P2-09: lecturas concurrentes con revisión lenta devuelven el log completo', async () => {
  const { root, ref, revision } = await fixture(500);
  await delayStat(3);
  const results = await bounded(
    Promise.all(Array.from({ length: 16 }, () => readLog(root, ref, { expectedRevision: revision }))),
  );
  for (const r of results) assert.equal(r.matched, 500);
});

test.skipIf(process.platform === 'win32')(
  'P2-09: un log modificado se rechaza antes de leer y después de leer, sin fugas de descriptores',
  async () => {
    const { root, ref, revision } = await fixture(50);
    const before = openFds();
    appendFileSync(join(root, '.foker/logs', `${ref}.log`), 'o│añadida\n');
    await assert.rejects(
      readLog(root, ref, { expectedRevision: revision }),
      (e: FokerError) => e.code === 'FKR-POL-001',
    );
    // Corte temprano (`to`) también cierra stream, readline y descriptor.
    await readLog(root, ref, { from: 1, to: 3 });
    await assert.rejects(readLog(root, ref, { expectedRevision: 'x' }), (e: FokerError) => e.code === 'FKR-POL-001');
    assert.equal(openFds(), before);
  },
);

test('P2-09: log extenso en streaming con límite de memoria de salida', async () => {
  const { root, ref, revision } = await fixture(50_000);
  await delayStat(10);
  const { lines, matched, truncated } = await bounded(
    readLog(root, ref, { expectedRevision: revision, limit: 10 }),
    20_000,
  );
  assert.equal(matched, 50_000);
  assert.equal(lines.length, 10);
  assert.equal(truncated, true);
  let count = 0;
  await readLog(root, ref, { expectedRevision: revision }, () => count++);
  assert.equal(count, 50_000);
});
