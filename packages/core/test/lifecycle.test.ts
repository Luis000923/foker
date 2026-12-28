// The life of the native engine: opening, errors, release, and its use from a worker. Each case runs in its own process.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';

const binding = JSON.stringify(fileURLToPath(new URL('../binding.cjs', import.meta.url)));
let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-life-'));
  for (let i = 0; i < 120; i++)
    writeFileSync(join(root, `f${i}.ts`), `import './f${i + 1}.js';\n${`export const x${i} = 1;\n`.repeat(20)}`);
});

const load = `const { FokerEngine } = require(${binding});`;
function run(code: string) {
  const r = spawnSync(process.execPath, ['--expose-gc', '-e', code, root], { encoding: 'utf8', timeout: 60_000 });
  expect({ signal: r.signal, status: r.status }, r.stderr).toEqual({ signal: null, status: 0 });
  return JSON.parse(r.stdout.trim().split('\n').at(-1) as string);
}
/** Runs `body` in `total` workers, four at a time, and counts how they end. */
const workers = (total: number, body: string) =>
  run(`const { Worker } = require('node:worker_threads');
const code = ${JSON.stringify(`${load} const { parentPort, workerData: root } = require('node:worker_threads'); (async () => { ${body} })();`)};
const seen = { ended: 0, errors: [], messages: [] };
const one = () => new Promise((done) => {
  const w = new Worker(code, { eval: true, workerData: process.argv[1] });
  w.on('error', (e) => seen.errors.push(e.message));
  w.on('message', (m) => seen.messages.push(m));
  w.on('exit', () => { seen.ended++; done(); });
});
(async () => {
  for (let i = 0; i < ${total}; i += 4) await Promise.all([one(), one(), one(), one()]);
  console.log(JSON.stringify(seen));
})();`);

it('opens, works and ends in a worker, and its errors arrive there', () => {
  const good = workers(
    8,
    'const e = await FokerEngine.open(root, {}); await e.refresh(); parentPort.postMessage(e.status().files > 0);',
  );
  expect(good).toEqual({ ended: 8, errors: [], messages: Array(8).fill(true) });
  const bad = workers(
    4,
    "try { await FokerEngine.open(root + '/none', {}); } catch (e) { parentPort.postMessage(/FKR-/.test(e.message)); }",
  );
  expect(bad).toEqual({ ended: 4, errors: [], messages: Array(4).fill(true) });
});

it('an engine is released after its use', () => {
  const seen = run(`${load} let released = 0; const registry = new FinalizationRegistry(() => released++);
(async () => {
  let finished = 0;
  for (let i = 0; i < 20; i++) {
    let e = await FokerEngine.open(process.argv[1], {});
    registry.register(e, i);
    const work = e.refresh();
    e = null;
    await new Promise((r) => setImmediate(r));
    gc();
    if ((await work).contentHash) finished++;
  }
  for (let i = 0; i < 50 && released < 20; i++) { gc(); await new Promise((r) => setTimeout(r, 10)); }
  console.log(JSON.stringify({ released, finished }));
})();`);
  expect(seen).toEqual({ released: 20, finished: 20 });
});
