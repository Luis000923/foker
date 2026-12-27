// Temporary diagnosis of EINVAL in concurrent `foker sync` on macOS. Never merged.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { mkdir, rm, rmdir, open, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const me = fileURLToPath(import.meta.url); const [mode, arg, n] = process.argv.slice(2);
const seconds = Number(process.env.SECONDS_EACH ?? 60);
const tally = {}; const add = (k) => { tally[k] = (tally[k] ?? 0) + 1; };
const shape = (p, root) => String(p).replace(root, '<root>').replace(/[0-9a-f]{12}/g, '<hex>').replace(/[0-9a-z]{8,9}-[0-9a-f]{8}/g, '<txid>');
const report = () => { for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(8), k); };
if (mode === 'make') { // one process creates a file in a directory that another one removes
  const end = Date.now() + seconds * 1000;
  for (let i = 0; Date.now() < end; i++) { const d = join(arg, `d${n}-${i}`);
    try { await mkdir(d, { recursive: true }); await writeFile(join(d, 'owner.json'), 'x'); add('ok'); } catch (e) { add(`${e.syscall} ${e.code} dir ${await readdir(d).then(() => 'exists', (x) => x.code)}`); }
    await rm(d, { recursive: true, force: true }).catch((e) => add(`rm ${e.code}`)); }
  report();
} else if (mode === 'remove') {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) for (const d of await readdir(arg).catch(() => [])) await rm(join(arg, d), { recursive: true, force: true }).catch(() => {});
} else if (mode === 'sync') {
  const { applySyncTransaction } = await import(pathToFileURL(process.env.SYNC_DIST ?? join(process.cwd(), 'packages/cli/dist/sync-transaction.js')).href);
  const end = Date.now() + seconds * 1000; const id = `${process.pid}`;
  while (Date.now() < end) {
    // Two processes inside the lock at the same time collide on this marker.
    const marker = `${arg}.inside`; let mine = false;
    const hooks = { afterLock: async () => { try { await writeFile(marker, id, { flag: 'wx' }); mine = true; } catch { add('OVERLAP: two holders of the lock'); } }, beforeCommit: async () => {}, afterCommitPoint: async () => { if (mine) { mine = false; await rm(marker, { force: true }); } } };
    try { await applySyncTransaction(arg, [{ path: 'a.txt', content: `a ${id} ${Math.random()}` }, { path: 'b/c.txt', content: `c ${id}` }], new Map(), hooks); add('applied'); }
    catch (e) { add(e.code?.startsWith('FKR') ? `${e.code} ${e.message.slice(0, 50)}` : `RAW ${e.syscall} ${e.code} ${shape(e.path, arg)}${e.dest ? ` -> ${shape(e.dest, arg)}` : ''}`); }
    if (mine) await rm(marker, { force: true });
  }
  report();
} else {
  const base = realpathSync(mkdtempSync(join(process.env.DIAG_DIR ?? tmpdir(), 'diag-')));
  const run = (...a) => new Promise((done) => { const c = spawn(process.execPath, [me, ...a], { stdio: ['ignore', 'pipe', 'inherit'] }); let t = ''; c.stdout.on('data', (d) => (t += d)); c.on('close', () => done(t)); });
  const show = (name, outs) => { const all = {}; for (const l of outs.join('').split('\n').filter(Boolean)) { const m = /^\s*(\d+) (.*)$/.exec(l); all[m[2]] = (all[m[2]] ?? 0) + Number(m[1]); } console.log(`== ${name}`); for (const [k, v] of Object.entries(all).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(8), k); };
  const p = join(base, 'p'); mkdirSync(p);
  show('primitive: create a file in a directory that is being removed', (await Promise.all([run('make', p, '1'), run('make', p, '2'), run('remove', p), run('remove', p)])));
  const s = join(base, 's'); mkdirSync(s);
  show('foker sync transactions, 4 processes, one project', await Promise.all([1, 2, 3, 4].map(() => run('sync', s))));
  const left = readdirSync(s, { recursive: true }); console.log('left:', left.join(' '));
  const a = await readFile(join(s, 'a.txt'), 'utf8'), c = await readFile(join(s, 'b/c.txt'), 'utf8'); console.log('files agree:', a.split(' ')[1] === c.split(' ')[1]);
  rmSync(base, { recursive: true, force: true });
}
