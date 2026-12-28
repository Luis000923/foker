/**
 * Which writes of a command are cut by the fault tests, for the two levels of coverage (docs/development.md).
 *
 * Ordinary runs: Linux tries every write. The other systems, where a process starts slowly, try the first and last
 * ones, where the state changes, and one of each seven. The choice depends only on the number of writes.
 *
 * FOKER_FAULTS=all (`nightly.yml` and the CI of a stable tag): every system tries every write, shared out between
 * independent tests, each with its own time limit.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Part {
  part: number;
  of: number;
  /** For the name of the test: empty when it is not divided. */
  label: string;
}

export const partsFor = (faults: string | undefined): Part[] =>
  faults === 'all'
    ? [1, 2, 3, 4].map((part) => ({ part, of: 4, label: ` (part ${part} of 4)` }))
    : [{ part: 1, of: 1, label: '' }];

/** The writes that one part cuts, from 1. */
export const cutsOf = (writes: number, { part, of }: Part, complete: boolean): number[] =>
  Array.from({ length: writes }, (_, i) => i + 1).filter(
    (n) => n % of === part % of && (complete || n <= 3 || n > writes - 5 || n % 7 === 0),
  );

const FAULTS = process.env['FOKER_FAULTS'];
export const PARTS = partsFor(FAULTS);

/** Runs `cut` for each write of the part, four at a time, and leaves a line for the log of the runner. */
export async function eachCut(name: string, writes: number, part: Part, cut: (n: number) => Promise<void>) {
  const points = cutsOf(writes, part, FAULTS === 'all' || process.platform === 'linux');
  const line = `${process.platform}-${process.arch} ${name}: part ${part.part}/${part.of}, ${points.length} of ${writes} writes`;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let n = points.shift(); n !== undefined; n = points.shift()) await cut(n);
    }),
  );
  const folder = process.env['RUNNER_TEMP'];
  if (folder) appendFileSync(join(folder, 'cuts.txt'), `${line}\n`);
}
