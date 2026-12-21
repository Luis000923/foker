#!/usr/bin/env node
// Dev-only: runs TLC on formal/budget/Budget.tla when a tla2tools.jar is available.
// Never downloads anything. Not part of the default scripts or CI.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modelDir = join(root, 'formal', 'budget');
const jar = process.env['TLA2TOOLS_JAR'] || join(homedir(), '.cache', 'tla', 'tla2tools.jar');

if (!existsSync(jar)) {
  console.log(`NOT_VERIFIED: no tla2tools.jar at ${jar}. Set TLA2TOOLS_JAR to run TLC (nothing is downloaded).`);
  process.exit(0);
}
const meta = mkdtempSync(join(tmpdir(), 'foker-tlc-'));
try {
  const run = spawnSync(
    'java',
    ['-cp', jar, 'tlc2.TLC', '-workers', 'auto', '-metadir', meta, '-config', 'Budget.cfg', 'Budget.tla'],
    { cwd: modelDir, stdio: 'inherit' },
  );
  if (run.error) {
    console.log(`NOT_VERIFIED: could not start java (${run.error.message}).`);
    process.exit(0);
  }
  if (run.status === 0) console.log('FORMALLY_CHECKED_MODEL: TLC found no error for the bounded constants.');
  else console.log(`TLC_FAILED: exit ${run.status}. See the output above.`);
  process.exit(run.status ?? 1);
} finally {
  rmSync(meta, { recursive: true, force: true });
}
