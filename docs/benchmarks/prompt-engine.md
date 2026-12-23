# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
48 labelled requests in es and en. Labels were written before the engine. Every third case is held out: the
synonym table and rules were adjusted with the other 32 only, and the held-out numbers were not tuned afterwards.
The same person wrote the corpus and the engine, so both splits are optimistic for real users.

Included skills only, no project recognition.

| Metric | Tuned (32) | Held out (16) |
|---|---|---|
| Skill precision | 0.615 | 0.533 |
| Skill recall | 0.930 | 0.923 |
| Task kind accuracy (first task) | 1.000 | 1.000 |
| Request language accuracy | 1.000 | 1.000 |
| Question rate | 0.156 | 0.125 |
| Question expected or not, correct | 1.000 | 1.000 |
| Forbidden quality expansions | 0 | 0 |
| Request tokens (average) | 12.2 | 13.4 |
| Brief tokens (average) | 165 | 191 |

The brief costs more input tokens than the raw request. **The quality of the final product with real models was
not measured**, nor whether the brief reduces correction rounds.
