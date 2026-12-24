# Context recall with full-text lexical evidence (ADR-061)

New measurement; [selfdev.md](selfdev.md) remains the historical baseline. Estimated tokens
(`bytes-lf/3.2@1`), no model involved. Oracle of `scripts/bench-selfdev.ts`, default budget,
**development tasks only** (even first hexadecimal digit of the commit hash). The design was chosen on
these tasks, so the figures are optimistic for unseen ones; see the reserved set in ADR-061.

| Corpus | Variant | Recall | Recall L1+ | File precision | F1 | Tokens | Files |
|---|---|---:|---:|---:|---:|---:|---:|
| `fdc16b5`, 220 commits, 76 tasks | before | 0.520 | 0.472 | 0.075 | 0.125 | 5997 | 16.2 |
| | after | 0.898 | 0.889 | 0.089 | 0.153 | 5558 | 25.2 |
| `6efda28`, 200 commits, 35 tasks | before | 0.492 | 0.451 | 0.050 | 0.087 | 5957 | 19.5 |
| | after | 0.776 | 0.744 | 0.067 | 0.117 | 5497 | 26.3 |

The two corpora overlap in history, so they are not independent evidence. The held-out half and three
external repositories are reported in ADR-061: **outside this repository packs spend more tokens and
cite more files than before**; the smaller token count holds for Foker only.

Reproduce (CLI and addon built; `--cache DIR` keeps the parent trees between runs):

```sh
node scripts/bench-selfdev.ts --ref fdc16b5 --commits 220 --hash-parity even --jobs 8 --json dev.json
node scripts/bench-selfdev.ts --ref 6efda28 --commits 200 --hash-parity even --jobs 8 --json v1.json
python3 scripts/bench-retrieval.py --arms F --out v2.json
```
