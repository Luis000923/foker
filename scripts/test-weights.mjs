// Renews scripts/test-weights.json from the logs of the Windows test jobs.
//
// Usage: node scripts/test-weights.mjs <log file>...
// A log: gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<job id>/logs > job.log
//
// Give the logs of every shard, and of several runs if possible: the weight of a file is the median of its durations.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const FILE_LINE = /(packages\/\S+\.test\.ts) \(\d+ tests?[^)]*\)\s+(\d+)\s*ms/;

/** @param {string[]} logs @returns {Record<string, number>} seconds per file, sorted by name */
export function weightsFromLogs(logs) {
  /** @type {Map<string, number[]>} */
  const seen = new Map();
  for (const log of logs)
    for (const line of stripVTControlCharacters(log).split('\n')) {
      const [, file, ms] = FILE_LINE.exec(line) ?? [];
      if (file) seen.set(file, [...(seen.get(file) ?? []), Number(ms)]);
    }
  return Object.fromEntries(
    [...seen]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, times]) => {
        times.sort((a, b) => a - b);
        return [file, Math.round((times[Math.floor(times.length / 2)] ?? 0) / 100) / 10];
      }),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const weights = weightsFromLogs(process.argv.slice(2).map((path) => readFileSync(path, 'utf8')));
  if (!Object.keys(weights).length) {
    console.error('usage: node scripts/test-weights.mjs <log file>... (no test file found in the logs)');
    process.exit(1);
  }
  writeFileSync(new URL('./test-weights.json', import.meta.url), `${JSON.stringify(weights, null, 2)}\n`);
  console.log(`${Object.keys(weights).length} files`);
}
