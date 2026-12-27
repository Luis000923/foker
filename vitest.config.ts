import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { enterTestNamespace } from './scripts/test-namespace.js';
import { DurationSequencer } from './scripts/test-shard.js';

// Linux: re-run inside a user/mount namespace whose private tmpfs the kernel frees at exit (scripts/test-namespace.ts).
await enterTestNamespace();

const packagesDir = fileURLToPath(new URL('./packages/', import.meta.url));

export default defineConfig({
  resolve: {
    // Los tests consumen el código fuente de los paquetes del workspace, sin compilar.
    alias: [
      // Narrow entry points published in package.json "exports" to keep CLI start-up light.
      { find: /^@foker\/engine\/exec$/, replacement: `${packagesDir}engine/src/exec/index.ts` },
      { find: /^@foker\/engine\/git$/, replacement: `${packagesDir}engine/src/git.ts` },
      { find: /^@foker\/([a-z-]+)$/, replacement: `${packagesDir}$1/src/index.ts` },
    ],
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    exclude: [...configDefaults.exclude],
    environment: 'node',
    // `--shard` and the order in CI follow the measured duration of each file (scripts/test-shard.ts).
    sequence: { sequencer: DurationSequencer },
    // Private temporary directory per run (namespace tmpfs, or kept and reported); reports writes outside it.
    // Then a temporary HOME and configuration inside it, with a tripwire on the real files (scripts/test-home.ts).
    globalSetup: ['./scripts/test-tmp.ts', './scripts/test-home.ts'],
    // Tests de integración (git, addon nativo, servidor MCP por stdio) necesitan más que el default de 5 s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Tests run inside agent hosts too: a host conversation id would make every test process one session (ADR-054).
    env: { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', FOKER_HOST_SESSION: '' },
  },
});
