/**
 * Isolated home per test run (vitest globalSetup, after test-tmp.ts so that it lives in the run directory).
 *
 * Every test process, and every child that inherits its environment, gets the allow-listed environment of
 * scripts/lib/isolation.mjs: temporary HOME, XDG, package manager and git configuration, no tokens or session bus.
 * A test that needs something real says so with `realHome()` from that module. This is a redirection, not a sandbox.
 *
 * The tripwire compares metadata of the real configuration before and after; in CI or with
 * FOKER_TEST_TRIPWIRE=fail a change fails the run.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertIsolated,
  createTripwire,
  isolatedEnv,
  realHomes,
  replaceEnv,
  reportTripwire,
  tripwireStrict,
} from './lib/isolation.mjs';

export default function setup(): () => void {
  const saved = { ...process.env };
  const homes = realHomes(saved);
  const tripwire = createTripwire({ env: saved, homes });
  const isolated = isolatedEnv({ root: mkdtempSync(join(tmpdir(), 'foker-home-')), base: saved });
  // Throws, so no test runs, when HOME cannot be redirected.
  assertIsolated(isolated.env, isolated.home, { realHomes: homes });
  replaceEnv(isolated.env);
  return () => {
    replaceEnv(saved);
    const strict = tripwireStrict(saved);
    if (reportTripwire(tripwire.check(), { strict })) {
      process.exitCode = 1;
      throw new Error('isolation: real configuration changed during the test run');
    }
  };
}
