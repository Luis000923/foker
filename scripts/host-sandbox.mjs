#!/usr/bin/env node
// Runs a real host client by hand without touching the person's configuration, services or accounts.
//
//   node scripts/host-sandbox.mjs [--project DIR] <client> [arguments...]
//   node scripts/host-sandbox.mjs opencode debug config
//
// Linux with bubblewrap only; anywhere else it refuses and starts nothing. Inside there is no network, no session
// bus and no real home: the client sees an empty one, so it has no account. The project (the current directory by
// default) is mounted read-only. Everything the client writes is lost at the end, and a service that it starts dies
// with the sandbox.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideSandbox, findOnPath, isolatedEnv, realHomes, runInSandbox } from './lib/isolation.mjs';

const INSIDE = '--inside';
let args = process.argv.slice(2);
if (args[0] === INSIDE) {
  assertInsideSandbox();
  const [, project, client, ...rest] = /** @type {[string, string, string, ...string[]]} */ (args);
  mkdirSync('/tmp/foker', { recursive: true });
  const { env } = isolatedEnv({ root: '/tmp/foker' });
  // Only this client is on PATH, for one that starts itself by name.
  const own = '/tmp/foker/client';
  mkdirSync(own);
  symlinkSync(client, join(own, basename(client)));
  env['PATH'] = [own, env['PATH']].join(delimiter);
  const run = spawnSync(client, rest, { cwd: project, env, stdio: 'inherit' });
  if (run.error) console.error(run.error.message);
  process.exit(run.status ?? 1);
}
let project = process.cwd();
if (args[0] === '--project') {
  project = resolve(args[1] ?? '.');
  args = args.slice(2);
}
project = realpathSync(project);
// Mounting a home, or a directory that holds one, would show the client everything in it.
const inside = realHomes().find(
  (home) => !relative(project, existsSync(home) ? realpathSync(home) : home).startsWith('..'),
);
if (inside) {
  console.error(`refused: ${project} is or contains a home directory; use --project DIR`);
  process.exit(2);
}
const [name, ...rest] = args;
if (!name || name.startsWith('-')) {
  console.error('usage: node scripts/host-sandbox.mjs [--project DIR] <client> [arguments...]');
  process.exit(2);
}
const client = findOnPath(name);
if (!client) {
  console.error(`${name} is not on PATH`);
  process.exit(2);
}
const run = runInSandbox({
  args: [fileURLToPath(import.meta.url), INSIDE, project, client, ...rest],
  binaries: [client],
  readonly: [fileURLToPath(new URL('../', import.meta.url)), project],
});
if (!run) console.error('refused: bubblewrap (Linux) is required, the client was not started');
process.exit(run ? (run.status ?? 1) : 1);
