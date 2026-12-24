# ADR-061 · Full-text lexical evidence in the Context Engine

- **Status**: Proposed.
- **Extends**: ADR-028 (lexical retrieval), ADR-032 (scope seeds and inflection), ADR-036, ADR-047.
- **Measurement**: [docs/benchmarks/selfdev-lexical.md](../benchmarks/selfdev-lexical.md).

## Context

On the history oracle (`bench:selfdev`, commit subject as query, changed code files as gold) the pack
found about half of the gold. The lexical index held only paths and *exported* symbols: a word that
appears in a function body, a private symbol or a comment was invisible. PageRank then spread the
little evidence it had towards hubs.

## Diagnosis (development set only)

Development set: tasks whose commit hash starts with an even hexadecimal digit (76 of the last 220
commits of `fdc16b5`). The odd half is reserved and was not looked at while designing the change.

- Ceiling: 164 of 166 existing gold files are eligible map files (the other 2 are generated), so a
  perfect ranking could reach a mean recall of 0.994. Indexing and budget are not the limit.
- Signal: 147 gold files share a word with the query in their path or exported names; 161 do anywhere
  in the file.

Misses at the default budget, classified by `scripts/bench-selfdev-causes.ts --hash-parity even`
(74 scorable tasks, 166 gold files). "No shared name" means no word in common between the subject and
the path or symbol names of the file.

| Cause | Before (81 misses) | No shared name | After (29 misses) | No shared name |
|---|---:|---:|---:|---:|
| appears with a larger budget | 11 | 2 | 5 | 0 |
| ranking cutoff (listed in `excluded` at 16k) | 19 | 2 | 8 | 4 |
| not even listed at 16k | 51 | 15 | 16 | 11 |

The misses that remain are 16 sources, 10 tests, 2 generated files and 1 config file. No miss is a
language the map does not index. Deleted and new files are not part of the gold.

Recall by budget, before and after: 1k 0.468 to 0.788, 2k 0.542 to 0.850, 4k 0.530 to 0.870, 8k 0.520
to 0.891, 16k 0.581 to 0.905.

## Decision

1. Per request, three BM25 fields over every eligible file of the map: full content, path, and names,
   signatures and docs of **all** symbols. Each is normalized to its own maximum and they are summed
   with weights 1, 0.5 and 0.5 (`content_weight`, `path_weight`, `symbol_weight`). Terms are split as
   identifiers, folded (accents, plural) and expanded with the existing es/en lexicon (alternatives
   weigh 0.6).
2. The best 20 files are the lexical seeds, replacing the exports-only index.
3. The final score is `ppr + lexical_blend × lexical × max(ppr)`, `lexical_blend` = 0.75.

`content_weight: 0` restores the previous behaviour. No rule names a file, directory or word of this
repository. Selection, budgets, representation levels and the pack format do not change.

## Ablation (development set, default budget)

| Variant | Recall | Recall L1+ | File precision | F1 | Tokens | Files |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 0.520 | 0.472 | 0.075 | 0.125 | 5997 | 16.2 |
| content seeds | 0.699 | 0.662 | 0.084 | 0.144 | 5677 | 19.1 |
| content + path seeds | 0.695 | 0.655 | 0.085 | 0.146 | 5305 | 18.4 |
| content + path + symbol seeds | 0.695 | 0.668 | 0.085 | 0.145 | 5339 | 18.6 |
| content seeds + blend 0.75 | 0.874 | 0.867 | 0.081 | 0.143 | 6208 | 25.2 |
| three fields + blend 0.25 | 0.842 | 0.818 | 0.091 | 0.157 | 5496 | 20.3 |
| three fields + blend 0.5 | 0.877 | 0.875 | 0.092 | 0.158 | 5736 | 22.8 |
| **three fields + blend 0.75 (adopted)** | **0.891** | **0.889** | **0.087** | **0.150** | **5837** | **25.1** |
| three fields + blend 1 | 0.889 | 0.884 | 0.079 | 0.140 | 5940 | 26.8 |

Content indexing and keeping a lexical share after PageRank are both needed. Path and symbol fields
add little to recall (0.874 to 0.891) but reach it with fewer tokens. Results between blend 0.5 and 1
are a plateau, so the exact value matters little.

Tried and not adopted:

- `related_max_fraction` 0.15: recall 0.908, but precision falls back to the baseline (0.075).
- No `core` section (measured with blend 0.5): same recall, precision 0.092 to 0.154 and about 470
  fewer tokens. This oracle cannot value the orientation `core` gives, so it stays.
- Offline prototype only: graph-neighbour propagation, test/source name pairing, commit scope words,
  query-term coverage, global rank and size priors, bigrams. None improved recall@16 by more than
  0.006. Extra L0 references (`outline_limits`) did not change recall.

## Reserved set

<!-- reserved-set: filled in by the coordinator -->

```sh
pnpm build && pnpm build:native
node scripts/bench-selfdev.ts --ref fdc16b5 --commits 220 --hash-parity odd --jobs 8 --json odd-new.json
```

The baseline for the same tasks is the odd half of a 220-commit run of the unmodified `fdc16b5`.

## Limits and costs

- **retrieval-v2 (arm F, 7 queries)** keeps recall@3, recall, definition and fragment recall, but one
  Spanish multi-word query drops a relevant file from rank 1 to 2 (MRR 1.000 to 0.929, nDCG 0.896 to
  0.853) and two packs grow (mean tokens at 8k: 1293 to 1565). The content index causes it; no blend
  value removes it.
- The development set and both guard corpora are this repository. The mechanisms are general, but no
  external repository was measured.
- Recall counts a file as found at any level; file precision stays low (0.087) because a pack cites
  about 25 files for one to six changed ones.
- Every request reads all eligible files from disk. `foker context` p50 on this repository went from
  392 to 400 ms (36 serial runs each). Cost grows with repository size; a persisted term index would be
  the next step if it matters.
- The content index always folds inflections, unlike the exports-only index (`inflection_folding`,
  ADR-032), which was not re-measured on Fixture B.
- A stale map plus changed files on disk already affected rendered bodies; it now affects ranking too.
  The in-memory pack cache is keyed by the map hash, as before.
- History (co-change) is not used.
