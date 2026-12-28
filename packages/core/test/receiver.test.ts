// The methods of the native engine turn their receiver into a pointer. The first guard is the one of Node: a function made
// for a class refuses any other receiver before the native code starts. This proves that guard, and not the checks of
// napi-rs that come after it (status and type tag), which no JavaScript reaches while it holds. It runs in another
// process: without the guard, a mistake would end it with a signal.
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
        throw new Error('accepted');
      } catch (error) {
        if (error.message !== 'Illegal invocation') throw new Error(name + ' ' + receivers.indexOf(receiver) + ': ' + error.message);
        refused++;
      }
  console.log(JSON.stringify({ methods: methods.length, refused, status: typeof engine.status() }));
})();
`;

it('Node refuses to call a method of the engine on anything else', () => {
  const root = mkdtempSync(join(tmpdir(), 'foker-receiver-'));
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  const binding = fileURLToPath(new URL('../binding.cjs', import.meta.url));
  const r = spawnSync(process.execPath, ['-e', program, binding, root], { encoding: 'utf8' });
  expect(r.signal, r.stderr).toBeNull();
  expect(r.status, r.stderr).toBe(0);
  const seen = JSON.parse(r.stdout);
  expect(seen.methods).toBeGreaterThan(5);
  expect(seen).toEqual({ methods: seen.methods, refused: seen.methods * 8, status: 'object' });
});
