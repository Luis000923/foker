/** Minimal unified diff for previews: nothing is written and no external tool runs. */

const CONTEXT = 3;
/** Above this many changed-region cells the region is shown as removed and added as a whole. */
const MAX_CELLS = 4_000_000;

type Op = { kind: ' ' | '-' | '+'; line: string };

const lines = (text: string): string[] => (text ? text.replace(/\n$/, '').split('\n') : []);

function operations(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const same = (line: string): Op => ({ kind: ' ', line });
  const middle: Op[] = [];
  if (x.length * y.length > MAX_CELLS) {
    middle.push(...x.map((line): Op => ({ kind: '-', line })), ...y.map((line): Op => ({ kind: '+', line })));
  } else {
    // Longest common subsequence, filled backwards.
    const width = y.length + 1;
    const table = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        table[i * width + j] =
          x[i] === y[j]
            ? (table[(i + 1) * width + j + 1] as number) + 1
            : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    for (let i = 0, j = 0; i < x.length || j < y.length; ) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push(same(x[i] as string));
        i++;
        j++;
      } else if (
        i < x.length &&
        (j >= y.length || (table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number))
      )
        middle.push({ kind: '-', line: x[i++] as string });
      else middle.push({ kind: '+', line: y[j++] as string });
    }
  }
  return [...a.slice(0, start).map(same), ...middle, ...a.slice(a.length - end).map(same)];
}

/** `before`/`after` are `null` for a file that does not exist on that side. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const ops = operations(lines(before ?? ''), lines(after ?? ''));
  const out = [
    `--- ${before === null ? '/dev/null' : `a/${path}`}`,
    `+++ ${after === null ? '/dev/null' : `b/${path}`}`,
  ];
  const changed = ops.flatMap((op, i) => (op.kind === ' ' ? [] : [i]));
  for (let n = 0; n < changed.length; ) {
    const from = Math.max(0, (changed[n] as number) - CONTEXT);
    let to = changed[n] as number;
    while (n < changed.length && (changed[n] as number) - to <= CONTEXT * 2) to = changed[n++] as number;
    const hunk = ops.slice(from, Math.min(ops.length, to + CONTEXT + 1));
    const count = (skip: Op['kind'], upTo: Op[]) => upTo.filter((op) => op.kind !== skip).length;
    const head = ops.slice(0, from);
    const oldCount = count('+', hunk);
    const newCount = count('-', hunk);
    out.push(
      `@@ -${count('+', head) + (oldCount ? 1 : 0)},${oldCount} +${count('-', head) + (newCount ? 1 : 0)},${newCount} @@`,
      ...hunk.map((op) => `${op.kind}${op.line.replace(/\r$/, '')}`),
    );
  }
  return `${out.join('\n')}\n`;
}
