/**
 * Vitest sequencer: splits the test files between shards, and orders them, by measured duration.
 *
 * Vitest splits by the hash of the path and gives every shard the same number of files, whatever they cost: with the
 * real durations of Windows, two shards got 525 s and 817 s of work. Here the longest file goes first, to the shard
 * with the least work so far. The order inside a run is the same, so no long file starts last and runs alone.
 *
 * The weights (`scripts/test-weights.json`, seconds on Windows) only move files between shards. A file without a
 * weight gets the median and a weight without a file is ignored, so every file runs in exactly one shard even with an
 * outdated table. Renew it with `scripts/test-weights.mjs`.
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

type Weights = Readonly<Record<string, number>>;

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Files from the longest to the shortest; the name decides a tie, so every runner computes the same order. */
export function longestFirst(files: readonly string[], weights: Weights): { file: string; weight: number }[] {
  const known = Object.values(weights).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? 1;
  return files
    .map((file) => ({ file, weight: Object.hasOwn(weights, file) ? (weights[file] ?? median) : median }))
    .sort((a, b) => b.weight - a.weight || byName(a.file, b.file));
}

/** Splits `files` into `count` groups with a similar total weight. Every file is in exactly one group. */
export function partition(files: readonly string[], count: number, weights: Weights): string[][] {
  const groups = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }));
  for (const { file, weight } of longestFirst(files, weights)) {
    const lightest = groups.reduce((best, group) => (group.total < best.total ? group : best));
    lightest.files.push(file);
    lightest.total += weight;
  }
  return groups.map((group) => group.files);
}

/** Files without a weight. New tests make the shards drift apart little by little: past a tenth, the run says it. */
export function unmeasured(files: readonly string[], weights: Weights): string[] {
  return files.filter((file) => !Object.hasOwn(weights, file));
}

export function readWeights(): Weights {
  return JSON.parse(readFileSync(new URL('./test-weights.json', import.meta.url), 'utf8'));
}

export class DurationSequencer extends BaseSequencer {
  private path(spec: TestSpecification): string {
    return relative(this.ctx.config.root, spec.moduleId).replaceAll('\\', '/');
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const paths = files.map((spec) => this.path(spec));
    const weights = readWeights();
    const unknown = unmeasured(paths, weights).length;
    if (unknown > paths.length / 10)
      console.warn(`${unknown} of ${paths.length} test files have no weight: renew it with scripts/test-weights.mjs`);
    const mine = new Set(partition(paths, count, weights)[index - 1]);
    return files.filter((spec) => mine.has(this.path(spec)));
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    // On the computer of a person, Vitest knows better: failed files first, then its own measures.
    if (!process.env['CI']) return super.sort(files);
    const order = new Map(
      longestFirst(
        files.map((spec) => this.path(spec)),
        readWeights(),
      ).map(({ file }, position) => [file, position]),
    );
    return [...files].sort((a, b) => (order.get(this.path(a)) ?? 0) - (order.get(this.path(b)) ?? 0));
  }
}
