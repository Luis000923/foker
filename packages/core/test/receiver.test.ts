// The macro of napi-rs turns the receiver of each method into a pointer to the engine. What is not an engine has to be
// refused before that pointer is used. It runs in another process: a mistake here would end it without an exception.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const program = `
const { createGzip } = require('node:zlib');
const { FokerEngine } = require(process.argv[1]);
const methods = Object.getOwnPropertyNames(FokerEngine.prototype).filter((n) => n !== 'constructor');
(async () => {
  const engine = await FokerEngine.open(process.argv[2], {});
  const fake = {};
  Object.setPrototypeOf(fake, FokerEngine.prototype);
  const receivers = [undefined, null, 7, {}, fake, Object.create(engine), new Proxy(engine, {}), createGzip()._handle];
  let refused = 0;
  for (const name of methods)
    for (const receiver of receivers)
      try {
        await FokerEngine.prototype[name].call(receiver, {});
        throw new Error('accepted: ' + name + ' ' + receivers.indexOf(receiver));
      } catch (error) {
        if (String(error.message).startsWith('accepted')) throw error;
        refused++;
      }
  for (let i = 0; i < 20; i++) {
    let other = await FokerEngine.open(process.argv[2], {});
    const work = other.refresh();
    other = null;
    globalThis.gc();
    await work;
  }
  console.log(JSON.stringify({ methods: methods.length, refused, status: typeof engine.status() }));
})();
`;

it('a method of the engine refuses any other receiver, and its work outlives the object', () => {
  const root = mkdtempSync(join(tmpdir(), 'foker-receiver-'));
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  const binding = fileURLToPath(new URL('../binding.cjs', import.meta.url));
  const r = spawnSync(process.execPath, ['--expose-gc', '-e', program, binding, root], { encoding: 'utf8' });
  expect(r.signal, r.stderr).toBeNull();
  expect(r.status, r.stderr).toBe(0);
  const seen = JSON.parse(r.stdout);
  expect(seen.methods).toBeGreaterThan(5);
  expect(seen).toEqual({ methods: seen.methods, refused: seen.methods * 8, status: 'object' });
});
