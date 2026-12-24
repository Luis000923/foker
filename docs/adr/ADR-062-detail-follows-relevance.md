# ADR-062 · Detail follows relevance in the Context Engine

- **Status**: Proposed.
- **Extends**: ADR-033 (focal view), ADR-036, ADR-061. The status of ADR-061 does not change.

## Context

ADR-061 finds more of the files a task needs. Outside this repository it also spent 1.1 to 2.1 times the tokens of the
engine before it. The cause was not the ranking but what each file costs. Related files by position in the pack, mean
tokens per task and files of the gold found there:

| Position | `foker` even half | `query` | `zod` | `vite` |
|---|---|---|---|---|
| 1 to 5 | 2672 tokens, 98 hits | 863, 96 | 1107, 71 | 1098, 54 |
| 6 to 10 | 886, 25 | 672, 12 | 670, 24 | 579, 32 |
| 11 and later | 1364, 14 | 2042, 22 | 992, 17 | 2035, 23 |

A file in position 30 paid for the signatures of everything it exports, like the one in position 6. The section with the
central files of the repository added 380 to 660 tokens for 2 to 11 hits in a whole set.

## Decision

1. The first `l2_count` related files (5) keep their detail. After them, a file that is not a direct neighbour of an
   anchor shows its two best matching signatures, exported or, without a match there, private.
   Of the private ones, only functions and types: the signature of a constant or an enum carries its value.
2. When no symbol matches, or every symbol does, the pack gives the path and six names. A file that exports nothing,
   most often a test, gives its path and how many symbols it has. Before, it was listed at L1 with nothing in it.
3. What is left out is counted (`// +12 símbolos`). The agent opens the file if it needs more.
4. The complete list stays when it costs up to `small_full_max_extra` tokens (64) or no more than the reduced view.
5. `core_fraction` goes from 0.1 to 0.05.

Ranking, seeds, anchors, budget and number of files do not change. There is no rule about languages, names or folders.

## Validation

Same oracle as ADR-061: the commit subject is the query and the code files it changed are the gold. "Before 061" is
`fdc16b5`, built from source. "With signatures" leaves out the files given only by path or names, also those that 061
listed at L1 with an empty body, so it is lower than the L1+ recall published there.

The rule was fixed, in writing, before the four validation repositories were cloned. They were measured, and then an
independent review found that the two signatures were the first by name and not the best, that values of private
constants could be shown, and that files without exports were not counted. The table is the corrected version. Its first
measurement gave the same recall in the four, and 2840, 2005, 2964 and 3616 tokens. No figure or limit was tuned on them.

| Set (tasks) | Engine | Recall | With signatures | File precision | Tokens |
|---|---|---:|---:|---:|---:|
| **Validation** `hono`, TypeScript (103) | before 061 | 0.689 | 0.477 | 0.071 | 3583 |
| | 061 | 0.835 | 0.667 | 0.074 | 4138 |
| | this ADR | 0.831 | 0.667 | 0.089 | **2835** |
| **Validation** `fastify`, JavaScript (81) | before 061 | 0.194 | 0.048 | 0.036 | 2286 |
| | 061 | 0.705 | 0.514 | 0.055 | 2961 |
| | this ADR | 0.748 | 0.564 | 0.053 | **2039** |
| **Validation** `axum`, Rust workspace (79) | before 061 | 0.521 | 0.476 | 0.037 | 4186 |
| | 061 | 0.908 | 0.842 | 0.048 | 4050 |
| | this ADR | 0.908 | 0.837 | 0.050 | **2982** |
| **Validation** `ripgrep`, Rust (92) | before 061 | 0.573 | 0.495 | 0.044 | 4514 |
| | 061 | 0.881 | 0.829 | 0.059 | 4482 |
| | this ADR | 0.881 | 0.829 | 0.059 | **3620** |
| Development `query` (108) | before 061 | 0.595 | 0.254 | 0.057 | 2201 |
| | 061 | 0.822 | 0.779 | 0.034 | 4618 |
| | this ADR | 0.822 | 0.778 | 0.033 | 2812 |
| Development `zod` (89) | before 061 | 0.386 | 0.364 | 0.047 | 3438 |
| | 061 | 0.653 | 0.569 | 0.054 | 3870 |
| | this ADR | 0.657 | 0.550 | 0.051 | 2551 |
| Development `vite` (90) | before 061 | 0.299 | 0.184 | 0.028 | 3001 |
| | 061 | 0.652 | 0.477 | 0.039 | 4733 |
| | this ADR | 0.670 | 0.464 | 0.037 | 2656 |
| Development `foker`, even half (76) | before 061 | 0.520 | 0.401 | 0.075 | 5997 |
| | 061 | 0.898 | 0.770 | 0.089 | 5558 |
| | this ADR | 0.907 | 0.749 | 0.090 | 4020 |
| `foker`, official 40 commits (18) | 061 | 0.875 | | 0.074 | 6196 |
| | this ADR | 0.903 | 0.593 | 0.074 | 4420 |
| `foker`, odd half (64) | 061 | 0.858 | | 0.082 | 5853 |
| | this ADR | 0.872 | 0.691 | 0.085 | 3930 |

Recall can rise because the budget saved lets in files that did not fit. On `retrieval-v2` the ranking figures, definition
recall and fragment recall are the same, with 948 tokens instead of 1210 at a budget of 8,000.

## Alternatives measured

On the development sets, tokens in the order `foker`, `query`, `zod`, `vite`:

- Ten files with full detail instead of five: 4873, 3145, 3135, 3252, with no more recall.
- Five signatures instead of two: 4515, 3039, 2963, 3302, with the same recall.
- Counting a word that every symbol of a file has: 3684 tokens on `query`, with the same signatures found.
- No exception for small files: fewer signatures for 40 to 130 tokens less.
- `related_max_fraction` 0.15 (ADR-061): lost a case of `retrieval-v2`.

## Limits

- File precision stays between 0.03 and 0.09: most files in a pack are still not in the commit. This ADR makes them
  cheap; it does not remove them.
- `query` still costs 1.28 times what it did before ADR-061, for 0.822 of recall instead of 0.595.
- Files with signatures fall by up to 0.021 of recall on the development sets and 0.005 on the validation ones.
- `foker task begin` derives a scope from files at L1 or more. A file with direct evidence that is now given by its names
  no longer widens it; this can only matter with fewer than three better files.
- A commit subject is not a request written by a person, and finding a file is not solving the task. Nothing here was
  measured with a real model. Tokens are estimates (`bytes-lf/3.2@1`).
- The odd half and the seven external repositories are now spent: the next change needs new ones.
