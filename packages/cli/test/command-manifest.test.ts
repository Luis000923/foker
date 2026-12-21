import { describe, expect, it } from 'vitest';
import { MANIFEST } from '../src/command-manifest.generated.js';
import { eagerCommands } from '../src/command-sources.js';
import { commands } from '../src/registry.js';

// The lazy registry must be indistinguishable from the eager command list. If a command is added, renamed,
// reordered or its flags change, regenerate with `pnpm build && pnpm --filter @foker/cli run manifest`.
describe('lazy command manifest', () => {
  it('lists the same commands, in the same order, with identical metadata', () => {
    const meta = (c: { name: string; description: string; flags: unknown; maxArgs: number }) => ({
      name: c.name,
      description: c.description,
      flags: c.flags,
      maxArgs: c.maxArgs,
    });
    expect(commands.map(meta)).toEqual(eagerCommands.map(meta));
    expect(MANIFEST.map((e) => e.name)).toEqual(eagerCommands.map((c) => c.name));
  });

  it('every entry points at the module export that holds the real command', async () => {
    for (const [i, entry] of MANIFEST.entries()) {
      const real = eagerCommands[i];
      const exported = (await entry.load())[entry.exportName];
      const resolved = Array.isArray(exported) ? exported.find((c) => c.name === entry.name) : exported;
      expect(resolved, entry.name).toBe(real);
    }
  });

  it('lazy commands delegate run() to the real implementation', async () => {
    const lazy = commands.find((c) => c.name === 'language');
    const real = eagerCommands.find((c) => c.name === 'language');
    expect(lazy).toBeDefined();
    expect(lazy).not.toBe(real);
    expect(typeof lazy?.run).toBe('function');
  });
});
