/**
 * Preloaded with `node --import`: makes the writes of the process fail from the one with number FAULT_AT on.
 * FAULT=kill ends the process there, as a power cut does; FAULT=ENOSPC says that the disk is full from then on.
 * FAULT_COUNT=file only counts them.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const at = Number(process.env['FAULT_AT'] ?? 0);
const kind = process.env['FAULT'] ?? 'kill';
let seen = 0;
const step = () => {
  seen++;
  if (!at || seen < at) return;
  if (kind === 'kill') {
    process.kill(process.pid, 'SIGKILL');
    // The signal may take a moment, and nothing may be written meanwhile.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  throw Object.assign(new Error(`${kind}: no space left on device, write`), { code: kind });
};
for (const name of ['copyFile', 'writeFile', 'rename', 'mkdir', 'link', 'appendFile']) {
  const original = fs.promises[name];
  fs.promises[name] = async (...args) => {
    step();
    return original(...args);
  };
}
// A log grows through a handle: opening it to append counts as its write.
const { open } = fs.promises;
fs.promises.open = async (path, flags, ...rest) => {
  if (flags === 'a') step();
  return open(path, flags, ...rest);
};
// Removing frees space, so only a cut stops it.
for (const name of ['rm', 'unlink', 'rmdir']) {
  const original = fs.promises[name];
  fs.promises[name] = async (...args) => {
    if (kind === 'kill') step();
    return original(...args);
  };
}
syncBuiltinESMExports();
process.on('exit', () => {
  if (process.env['FAULT_COUNT']) fs.writeFileSync(process.env['FAULT_COUNT'], String(seen));
});
