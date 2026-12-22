import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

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
    // Private temporary directory per run, removed at the end; reports writes outside it (scripts/test-tmp.ts).
    globalSetup: ['./scripts/test-tmp.ts'],
    // Tests de integración (git, addon nativo, servidor MCP por stdio) necesitan más que el default de 5 s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Tests run inside agent hosts too: a host conversation id would make every test process one session (ADR-054).
    env: { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', FOKER_HOST_SESSION: '' },
  },
});
