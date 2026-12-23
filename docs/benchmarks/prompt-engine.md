# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Independent check, first version

A reviewer ran 28 requests that the author of the engine never saw, against the first version: skill recall
0.54, precision 0.57, questions 21 of 24, task split 22 of 24, whole products 0 of 4. The held-out third of that
version had reported 0.92 recall and 0.53 precision: a held-out set written by the author of the engine
overestimates. **The current version has not been run against independent requests.** Expect its real figures to
be clearly below the ones here.

## Current version, author-written corpus

| Metric | Tuned (61) | Held out, first run (30) | Held out, after two fixes (30) |
|---|---|---|---|
| Skill precision | 0.988 | 0.936 | 0.957 |
| Skill recall | 1.000 | 1.000 | 1.000 |
| Task kind accuracy (first task) | 1.000 | 1.000 | 1.000 |
| Request language accuracy | 1.000 | 1.000 | 1.000 |
| Number of tasks correct (43 labelled) | 1.000 | 0.929 | 0.929 |
| Whole products recognised | 1.000 | 1.000 | 1.000 |
| Question expected or not, correct | 1.000 | 1.000 | 1.000 |
| Forbidden quality expansions | 0 | 1 | 0 |
| Request tokens (average) | 12.7 | 13.5 | 13.5 |
| Brief tokens (average) | 203 | 212 | 208 |

The held-out first run showed a UI constraint on a data task and `debugging` on an aesthetic complaint; both
were fixed, so the last column is no longer blind. Near-perfect figures on the tuned split only say that the
rules cover their own examples.

The brief costs more input tokens than the raw request. **The quality of the final product with real models was
not measured**, nor whether the brief reduces correction rounds.
