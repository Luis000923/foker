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
2. When no symbol matches (the words are in a body or a comment), the pack gives the path and six names.
3. What is left out is counted (`// +12 símbolos`). The agent opens the file if it needs more.
4. The complete list stays when it costs up to `small_full_max_extra` tokens (64) or no more than the reduced view.
5. `core_fraction` goes from 0.1 to 0.05.

Ranking, seeds, anchors, budget and number of files do not change. There is no rule about languages, names or folders.

## Validation

Same oracle as ADR-061: the commit subject is the query and the code files it changed are the gold. The rule was fixed,
in writing, before the four validation repositories were cloned, and they were measured once. "Before 061" is
`fdc16b5`, built from source. L1+ recall leaves out files given only as path and names.

| Set (tasks) | Engine | Recall | L1+ recall | File precision | Tokens |
|---|---|---:|---:|---:|---:|
| **Validation** `hono`, TypeScript (103) | before 061 | 0.689 | 0.539 | 0.071 | 3583 |
| | 061 | 0.835 | 0.800 | 0.074 | 4138 |
| | this ADR | 0.831 | 0.800 | 0.089 | **2840** |
| **Validation** `fastify`, JavaScript (81) | before 061 | 0.194 | 0.048 | 0.036 | 2286 |
| | 061 | 0.705 | 0.675 | 0.055 | 2961 |
| | this ADR | 0.748 | 0.740 | 0.052 | **2005** |
| **Validation** `axum`, Rust workspace (79) | before 061 | 0.521 | 0.476 | 0.037 | 4186 |
| | 061 | 0.908 | 0.880 | 0.048 | 4050 |
| | this ADR | 0.908 | 0.875 | 0.050 | **2964** |
| **Validation** `ripgrep`, Rust (92) | before 061 | 0.573 | 0.495 | 0.044 | 4514 |
| | 061 | 0.881 | 0.863 | 0.059 | 4482 |
| | this ADR | 0.881 | 0.863 | 0.059 | **3616** |
| Development `query` (108) | before 061 | 0.595 | 0.254 | 0.057 | 2201 |
| | 061 | 0.822 | 0.812 | 0.034 | 4618 |
| | this ADR | 0.822 | 0.811 | 0.033 | 2805 |
| Development `zod` (89) | before 061 | 0.386 | 0.364 | 0.047 | 3438 |
| | 061 | 0.653 | 0.644 | 0.054 | 3870 |
| | this ADR | 0.657 | 0.625 | 0.051 | 2535 |
| Development `vite` (90) | before 061 | 0.299 | 0.195 | 0.028 | 3001 |
| | 061 | 0.652 | 0.628 | 0.039 | 4733 |
| | this ADR | 0.670 | 0.638 | 0.037 | 2727 |
| `foker`, official 40 commits (18) | 061 | 0.875 | | 0.074 | 6196 |
| | this ADR | 0.903 | 0.861 | 0.074 | 4423 |
| `foker`, odd half (64) | 061 | 0.858 | | 0.082 | 5853 |
| | this ADR | 0.880 | 0.877 | 0.085 | 3917 |

Recall can rise because the budget saved lets in files that did not fit. On `retrieval-v2` the ranking figures, definition
recall and fragment recall are the same, with 948 tokens instead of 1210 at a budget of 8,000.

## Alternatives measured

On the development sets, tokens in the order `foker`, `query`, `zod`, `vite`:

- Ten files with full detail instead of five: 4873, 3145, 3135, 3252, with no more recall.
- Five signatures instead of two: 4515, 3039, 2963, 3302, with the same recall.
- Only exported symbols: L1+ recall falls from 0.811 to 0.762 on `query`.
- No exception for small files: L1+ recall falls from 0.625 to 0.564 on `zod`.
- `related_max_fraction` 0.15 (ADR-061): lost a case of `retrieval-v2`.

## Limits

- File precision stays between 0.03 and 0.09: most files in a pack are still not in the commit. This ADR makes them
  cheap; it does not remove them.
- `query` still costs 1.27 times what it did before ADR-061, for 0.822 of recall instead of 0.595.
- L1+ recall falls a little on `foker` even half (0.889 to 0.870) and `zod` (0.644 to 0.625).
- A commit subject is not a request written by a person, and finding a file is not solving the task. Nothing here was
  measured with a real model. Tokens are estimates (`bytes-lf/3.2@1`).
- The odd half and the seven external repositories are now spent: the next change needs new ones.
