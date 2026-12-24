/**
 * Median and 95th percentile (nearest rank) of a set of measurements.
 * @param {number[]} values
 */
export function summarize(values) {
  if (values.length === 0) throw new Error('stats: no values');
  const sorted = [...values].sort((a, b) => a - b);
  const at = (/** @type {number} */ i) => /** @type {number} */ (sorted[i]);
  const half = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? at(half) : (at(half - 1) + at(half)) / 2,
    p95: at(Math.ceil((95 * sorted.length) / 100) - 1),
  };
}
