import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { longestFirst, partition, readWeights, unmeasured } from '../../../scripts/test-shard.js';
import { weightsFromLogs } from '../../../scripts/test-weights.mjs';

const packagesDir = fileURLToPath(new URL('../../', import.meta.url));
const inventory = readdirSync(packagesDir).flatMap((name) =>
  readdirSync(`${packagesDir}${name}`, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /^(?:src|test)\/.*\.test\.ts$/.test(file))
    .map((file) => `packages/${name}/${file}`),
);

describe('test shards', () => {
  it.each([1, 2, 3, 4, 7])('%i shards run every test file exactly once', (count) => {
    const shards = partition(inventory, count, readWeights());
    expect(shards).toHaveLength(count);
    expect(shards.flat().sort()).toEqual([...inventory].sort());
  });

  it('every runner computes the same shards, whatever order the file system gives', () => {
    expect(partition([...inventory].reverse(), 3, readWeights())).toEqual(partition(inventory, 3, readWeights()));
  });

  it('an outdated table moves files, it never drops one', () => {
    const files = ['a', 'b', 'new', 'constructor'];
    const shards = partition(files, 2, { a: 9, b: 1, deleted: 50 });
    expect(shards.flat().sort()).toEqual([...files].sort());
    expect(partition(files, 2, {}).flat().sort()).toEqual([...files].sort());
  });

  it('knows which files have no weight', () => {
    expect(unmeasured(['a', 'new', 'constructor'], { a: 1, deleted: 2 })).toEqual(['new', 'constructor']);
  });

  it('balances the load and starts with the longest file', () => {
    const weights = { a: 8, b: 5, c: 4, d: 1 };
    expect(partition(['d', 'c', 'b', 'a'], 2, weights)).toEqual([
      ['a', 'd'],
      ['b', 'c'],
    ]);
    expect(longestFirst(['d', 'a', 'b'], weights).map(({ file }) => file)).toEqual(['a', 'b', 'd']);
  });

  it('reads the durations from the log of a job', () => {
    const log = [
      '2026-01-01T00:00:00Z \u001b[32m✓\u001b[39m packages/x/test/a.test.ts (55 tests | 8 skipped) 102522ms',
      '2026-01-01T00:00:00Z  ✓ packages/x/test/b.test.ts (1 test) 40ms',
      '2026-01-01T00:00:00Z    ✓ a test of packages/x/test/c.test.ts 12ms',
    ].join('\n');
    expect(weightsFromLogs([log])).toEqual({ 'packages/x/test/a.test.ts': 102.5, 'packages/x/test/b.test.ts': 0 });
  });
});
