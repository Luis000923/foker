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
   with weights 1, 0.5 and 0.5 (`content_weight`, `path_weight`, `symbol_weight`). Text is composed to
   NFC and split into identifier subterms, folded (accents, plural) and expanded with the existing
   es/en lexicon (alternatives weigh 0.6). A compound identifier (`fromNative`, `normalize_lexical`) is
   also indexed and queried whole, which raises its author file over files that only hold its parts.
2. A file whose lines average more than 500 bytes (minified or packed) speaks only through its path.
3. The best 20 files are the lexical seeds, replacing the exports-only index.
4. The final score is `ppr + lexical_blend × lexical × max(ppr)`, `lexical_blend` = 0.75, only for
   files whose lexical score is at least `lexical_floor` = 0.35 of the best one.

`content_weight: 0` restores the previous behaviour. The five parameters are internal calibration: they
are part of the native contract and of the pack schema, and no CLI or MCP option sets them. No rule
names a file, directory or word of this repository. Selection, budgets, representation levels and the
pack format do not otherwise change.

## Ablation (development set, default budget)

Measured on the first version, before whole identifiers, minified files and `lexical_floor`; the
adopted row of that version is followed by the final one.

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
| **final: identifiers + floor 0.35** | **0.898** | **0.889** | **0.089** | **0.153** | **5558** | **25.2** |

Content indexing and keeping a lexical share after PageRank are both needed. Path and symbol fields
add little to recall (0.874 to 0.891) but reach it with fewer tokens. Results between blend 0.5 and 1
are a plateau, so the exact value matters little.

Cuts for the long tail, tried on the development set and three external repositories:

- A floor of 0.5 or 0.6, or blending only the best 20, saves more tokens but loses up to 0.06 recall.
- `related_min_relative` 0.55 brings tokens near the baseline and loses 0.06 to 0.09 recall.
- Floor 0.35 with `related_max_fraction` 0.15 saves more (development 5052 tokens, zod 2923, vite
  4018, recall within 0.02 of the first version), but file precision on this repository drops to 0.077,
  packs cite more files and one retrieval-v2 case is lost at 1k. Not adopted.

Tried and not adopted:

- `related_max_fraction` 0.15: recall 0.908, but precision falls back to the baseline (0.075).
- No `core` section (measured with blend 0.5): same recall, precision 0.092 to 0.154 and about 470
  fewer tokens. This oracle cannot value the orientation `core` gives, so it stays.
- Offline prototype only: graph-neighbour propagation, test/source name pairing, commit scope words,
  query-term coverage, global rank and size priors, bigrams. None improved recall@16 by more than
  0.006. Extra L0 references (`outline_limits`) did not change recall.

## Held-out half

The odd half was measured twice, once per version, by the coordinator of the change and not by its author.
The second time was only a check for regressions. It is
**held out, not independent**: it shares gold files with the development half in 47 of 64 tasks.

| Odd half (60 tasks with gold) | Recall | File precision | F1 | Tokens | Files |
|---|---:|---:|---:|---:|---:|
| baseline | 0.446 | 0.066 | 0.110 | 6259 | 17.0 |
| first version | 0.858 | 0.082 | 0.145 | 6168 | 26.2 |
| final (regression check only) | 0.858 | 0.082 | 0.145 | 5853 | 26.8 |

34 tasks improve and none gets worse; the 95% interval of the recall difference is +0.309 to +0.518.
The official 40-commit run (18 usable tasks) goes from 0.50 to 0.85 (first version) and 0.88 (final), at
6460, 6439 and 6196 tokens. Only one of its tasks has Rust gold. Without the
conventional commit prefix of the subject, closer to a normal request, recall goes from 0.342 to 0.753
(first version, measured by the reviewer).

The odd half is spent: the final version was tuned only on the even half and the external
repositories.

```sh
pnpm build && pnpm build:native
node scripts/bench-selfdev.ts --ref fdc16b5 --commits 220 --hash-parity odd --jobs 8 --json odd-new.json
```

## Other repositories

Same oracle on the last 150 commits of public clones of three projects. They were used to choose
`lexical_floor`, so they are not held out either.

| Repository (tasks) | Variant | Recall | Recall L1+ | File precision | Tokens | Files |
|---|---|---:|---:|---:|---:|---:|
| `query` (108) | baseline | 0.595 | 0.254 | 0.057 | 2201 | 15.5 |
| | first version | 0.816 | 0.804 | 0.032 | 4810 | 46.0 |
| | final | 0.822 | 0.812 | 0.034 | 4618 | 45.4 |
| `zod` (89) | baseline | 0.386 | 0.364 | 0.047 | 3438 | 15.2 |
| | first version | 0.636 | 0.625 | 0.053 | 4240 | 25.0 |
| | final | 0.653 | 0.644 | 0.054 | 3870 | 24.6 |
| `vite` (90) | baseline | 0.299 | 0.195 | 0.028 | 3001 | 21.9 |
| | first version | 0.656 | 0.631 | 0.038 | 4994 | 37.3 |
| | final | 0.652 | 0.628 | 0.039 | 4733 | 36.9 |

**Outside this repository the gain is paid with more tokens and files** (1.1 to 2.1 times the tokens of
the baseline). The floor trims 4 to 9% of it; no cut tried brought tokens back to the baseline without
losing the recall. Packs stay within the budget: the baseline simply left much of it unused.

## Limits and costs

- A qualified name (`Engine.fromNative`) or a name with outer underscores (`__init__`) in the request is
  matched by its parts only. A file that repeats one part in its path can still rank first.
- The smaller token count holds for this repository only (see above).
- File precision stays low (0.089) because a pack cites about 25 files for one to six changed ones,
  and on `query` it falls from 0.057 to 0.034.
- Recall counts a file as found at any level.
- Every request reads all eligible files from disk. `foker context` p50 on this repository went from
  384 to 391 ms (36 serial runs each). On a project of 6,000 files with a map the reviewer measured
  1806 ms for the baseline and 2525 ms for the final version (+40%, median of 9 interleaved runs), with the
  same memory. A persisted term
  index would be the next step if it matters.
- retrieval-v2 (arm F, 7 queries) no longer regresses: at 8k, baseline / first version / final: MRR
  1.000 / 0.929 / 1.000, nDCG 0.896 / 0.853 / 0.926, precision 0.748 / 0.745 / 0.769, tokens 1293 /
  1565 / 1210. The first version ranked `native-pack.mjs` over the file that writes `fromNative`.
- On the older `6efda28` corpus (even half, 35 tasks) the final version gives 0.776 recall at 5497
  tokens; the first gave 0.791 at 5787 and the baseline 0.492 at 5957.
- The content index always folds inflections, unlike the exports-only index (`inflection_folding`,
  ADR-032), which was not re-measured on Fixture B.
- A stale map plus changed files on disk already affected rendered bodies; it now affects ranking too.
  The in-memory pack cache is keyed by the map hash, as before.
- History (co-change) is not used.
