# Context recall with full-text lexical evidence (ADR-061)

New measurement; [selfdev.md](selfdev.md) remains the historical baseline. Estimated tokens
(`bytes-lf/3.2@1`), no model involved. Oracle of `scripts/bench-selfdev.ts`, default budget,
**development tasks only** (even first hexadecimal digit of the commit hash). The design was chosen on
these tasks, so the figures are optimistic for unseen ones; see the reserved set in ADR-061.

| Corpus | Variant | Recall | Recall L1+ | File precision | F1 | Tokens | Files |
|---|---|---:|---:|---:|---:|---:|---:|
| `fdc16b5`, 220 commits, 76 tasks | before | 0.520 | 0.472 | 0.075 | 0.125 | 5997 | 16.2 |
| | after | 0.891 | 0.889 | 0.087 | 0.150 | 5837 | 25.1 |
| `6efda28`, 200 commits, 35 tasks | before | 0.492 | 0.451 | 0.050 | 0.087 | 5957 | 19.5 |
| | after | 0.791 | 0.752 | 0.072 | 0.124 | 5787 | 26.5 |

Recall by budget on the first corpus: 1k 0.468 to 0.788, 2k 0.542 to 0.850, 4k 0.530 to 0.870, 8k
0.520 to 0.891, 16k 0.581 to 0.905.

The two corpora overlap in history, so they are not independent evidence.

Reproduce (CLI and addon built; `--cache DIR` keeps the parent trees between runs):

```sh
node scripts/bench-selfdev.ts --ref fdc16b5 --commits 220 --hash-parity even --jobs 8 --json dev.json
node scripts/bench-selfdev.ts --ref 6efda28 --commits 200 --hash-parity even --jobs 8 --json v1.json
python3 scripts/bench-retrieval.py --arms F --out v2.json
node scripts/bench-selfdev-causes.ts --ref fdc16b5 --commits 220 --hash-parity even --json causes.json
```
